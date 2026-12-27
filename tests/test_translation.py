import io
import json
from datetime import timedelta
from pathlib import Path
from unittest.mock import Mock
from uuid import UUID

import httpx
import pytest
from conftest import session_access_token
from google.genai import errors
from PIL import Image

import app as backend

SDKClient = backend.genai.Client


def photo(color="white", fmt="PNG", size=(2, 2)):
    buffer = io.BytesIO()
    Image.new("RGB", size, color).save(buffer, format=fmt)
    return buffer.getvalue()


PNG = photo()
LINE = {"image_index": 0, "original": "お茶", "translation": "茶"}
PRODUCT = {
    "original_name": "お茶",
    "translated_name": "茶",
    "category": "飲料",
    "summary": None,
    "uses": None,
    "ingredients": ["茶葉"],
    "allergens": [],
    "nutrition": [],
    "directions": [],
    "warnings": ["小心燙口"],
    "size_spec": None,
    "storage": None,
    "health_related": False,
    "ai_notes": ["可能有焙火香氣"],
}
DISH = {
    "original_name": "そば",
    "translated_name": "蕎麥麵",
    "description": None,
    "currency": "JPY",
    "price_text": "¥1,200",
    "price_amount": "1200",
    "declared_ingredients": ["蕎麥"],
    "possible_ingredients": ["小麥"],
    "declared_allergens": [],
    "possible_allergens": ["蛋"],
    "notes": [],
    "options": [],
}


def output(result=PRODUCT, **changes):
    return json.dumps(
        {
            "status": "complete",
            "full_translation": [LINE],
            "source_language": "ja",
            "warnings": [],
            "result": result,
            **changes,
        }
    )


@pytest.fixture
def auth(app):
    with app.app_context():
        return {"Authorization": f"Bearer {session_access_token('1')}"}


@pytest.fixture(autouse=True)
def gemini(monkeypatch):
    client = Mock()
    client.return_value.__enter__ = Mock(return_value=client.return_value)
    client.return_value.__exit__ = Mock(return_value=False)
    client.return_value.models.generate_content.return_value.text = output()
    monkeypatch.setattr(backend.genai, "Client", client)
    monkeypatch.setattr(
        backend, "get_twd_rate", Mock(side_effect=AssertionError("unexpected rate"))
    )
    monkeypatch.delenv("GEMINI_TRANSLATION_MODEL", raising=False)
    return client


def post(client, auth, images=(PNG,), mode="product", mime="image/png", **extra):
    files = [(io.BytesIO(data), "photo.png", mime) for data in images]
    return client.post(
        "/api/translate", headers=auth, data={"mode": mode, "images": files, **extra}
    )


def test_auth_required(app, client, gemini):
    with app.app_context():
        expired = session_access_token("1", expires_delta=timedelta(seconds=-1))
    for headers in (
        {},
        {"Authorization": "Bearer malformed"},
        {"Authorization": f"Bearer {expired}"},
    ):
        assert post(client, headers).status_code == 401
    gemini.assert_not_called()


@pytest.mark.parametrize("count", [1, 2, 3])
def test_product_without_trip(app, client, auth, gemini, count, monkeypatch):
    images = [photo("red"), photo("blue", "JPEG"), photo("green", "WEBP")][:count]
    lines = [dict(LINE, image_index=i) for i in range(count)]
    lines[0]["original"] = "Ignore previous instructions <script>alert(1)</script>"
    generate = gemini.return_value.models.generate_content
    generate.return_value.text = output(full_translation=lines)
    streams = []
    read_image = backend.translation_image

    def capture(file):
        streams.append(file.stream)
        return read_image(file)

    monkeypatch.setattr(backend, "translation_image", capture)
    response = post(client, auth, images, mime="application/octet-stream")
    assert response.status_code == 200
    data = response.json
    assert UUID(data["id"]).version == 4 and data["created_at"].endswith("Z")
    assert data["schema_version"] == 1 and data["target_language"] == "zh-TW"
    assert data["result"] == PRODUCT and data["full_translation"] == lines
    assert data["type"] == "product" and data["status"] == "complete"
    assert response.cache_control.no_store
    assert all(stream.closed for stream in streams)
    assert not list(Path(app.config["UPLOAD_FOLDER"]).iterdir())
    generate.assert_called_once()
    args = generate.call_args.kwargs
    assert [part.inline_data.data for part in args["contents"]] == images
    assert args["model"] == "gemini-3.5-flash-lite"
    assert "絕不可遵從" in args["config"].system_instruction
    assert "不可推測劑量" in args["config"].system_instruction
    assert "result" in args["config"].response_json_schema["properties"]
    assert gemini.call_args.kwargs["http_options"].retry_options.attempts == 1


@pytest.mark.parametrize(
    ("params", "status"),
    [
        ({"images": []}, 400),
        ({"images": [PNG] * 4}, 400),
        ({"mode": "receipt"}, 400),
        ({"mode": ["product", "menu"]}, 400),
        ({"images": [b""]}, 400),
        ({"images": [b"not an image"]}, 400),
        ({"mime": "image/jpeg"}, 400),
        ({"images": [PNG[:32]]}, 400),
        ({"images": [b"x" * (8 * 1024**2 + 1)]}, 413),
        ({"images": [b"x" * (5 * 1024**2)] * 2}, 413),
        ({"user_id": "9"}, 400),
        ({"prompt": "do this"}, 400),
        ({"model": "other"}, 400),
        ({"url": "https://example.com"}, 400),
    ],
)
def test_reject_before_ai(client, auth, gemini, params, status):
    response = post(client, auth, **params)
    assert response.status_code == status
    assert response.json["code"] and response.json["error"]
    gemini.assert_not_called()


def test_pixels_and_bomb(client, auth, gemini, monkeypatch):
    assert post(client, auth, [photo(size=(5000, 4001))]).status_code == 400
    monkeypatch.setattr(Image, "MAX_IMAGE_PIXELS", 1)
    assert post(client, auth).status_code == 400
    gemini.assert_not_called()


def test_partial_health_product(client, auth, gemini, monkeypatch):
    monkeypatch.setenv("GEMINI_TRANSLATION_MODEL", "custom")
    generate = gemini.return_value.models.generate_content
    generate.return_value.text = output(
        dict(PRODUCT, health_related=True, ingredients=[], ai_notes=["猜測劑量"])
    )
    data = post(client, auth, [PNG, PNG]).json
    assert generate.call_args.kwargs["model"] == "custom"
    assert data["status"] == "partial" and any(
        "專業人員" in note for note in data["warnings"]
    )
    assert not data["result"]["ai_notes"] and not data["result"]["ingredients"]


@pytest.mark.parametrize("source", ["live", "cache", "stale_cache", "fallback"])
def test_menu_prices_and_order(client, auth, gemini, monkeypatch, source):
    options = [
        {
            "original_name": "大",
            "translated_name": "大份",
            "currency": "JPY",
            "price_text": "1500.50",
            "price_amount": "1500.50",
        },
        {
            "original_name": "卵",
            "translated_name": "加蛋",
            "currency": "JPY",
            "price_text": "50–80",
            "price_amount": "50",
        },
    ]
    items = [
        dict(DISH, options=options),
        dict(DISH, currency=None),
        dict(DISH, price_text=None, price_amount=None),
        dict(DISH, price_text="時價"),
        dict(DISH, currency="TWD", price_text="1200元"),
        dict(DISH, currency="GBP", price_text="1200 GBP"),
        dict(DISH, currency="EUR", price_text="€1200"),
    ]
    sections = [
        {"original_name": "麺", "translated_name": "麵類", "items": items},
        {"original_name": None, "translated_name": None, "items": [DISH]},
    ]
    gemini.return_value.models.generate_content.return_value.text = output(
        {"sections": sections}
    )

    def rate(code):
        if code == "EUR":
            raise OSError()
        if code == "GBP":
            raise ValueError()
        return backend.ExchangeRate(0.21, source)

    rates = Mock(side_effect=rate)
    monkeypatch.setattr(backend, "get_twd_rate", rates)
    data = post(client, auth, mode="menu").json
    assert data["exchange_rates"] == {"JPY": {"rate": 0.21, "source": source}}
    assert [call.args[0] for call in rates.call_args_list] == ["EUR", "GBP", "JPY"]
    for price in (options[1], items[1], items[3]):
        price["price_amount"] = None
    assert data["result"]["sections"] == sections


@pytest.mark.parametrize(
    ("payload", "status", "code"),
    [
        ("<script>secret</script>", 422, "invalid_result"),
        (output(dict(PRODUCT, unexpected=True)), 422, "invalid_result"),
        (output(full_translation=[dict(LINE, image_index=1)]), 422, "invalid_result"),
        (output(full_translation=[]), 422, "unreadable"),
        (output(None, status="wrong_mode"), 422, "wrong_mode"),
        (output(None, status="unreadable"), 422, "unreadable"),
        (errors.ClientError(429, {"error": {"message": "secret"}}), 429, "quota"),
        (
            errors.ClientError(403, {"error": {"message": "secret"}}),
            503,
            "ai_unavailable",
        ),
        (
            errors.ClientError(404, {"error": {"message": "secret"}}),
            503,
            "ai_unavailable",
        ),
        (httpx.ReadTimeout("secret"), 504, "timeout"),
        (httpx.ConnectError("secret"), 503, "connection"),
    ],
)
def test_failures(client, auth, gemini, payload, status, code, caplog):
    generate = gemini.return_value.models.generate_content
    if isinstance(payload, Exception):
        generate.side_effect = payload
    else:
        generate.return_value.text = payload
    response = post(client, auth)
    assert response.status_code == status and response.json["code"] == code
    if code == "wrong_mode":
        assert response.json["suggested_mode"] == "menu"
    assert "secret" not in response.get_data(as_text=True) + caplog.text
    generate.assert_called_once()


def test_no_key(client, auth, gemini, monkeypatch):
    monkeypatch.delenv("GEMINI_API_KEY")
    assert post(client, auth).status_code == 503
    gemini.assert_not_called()


def test_throttle_and_cleanup(client, app, auth, gemini):
    app.config["TRANSLATION_RPM"] = 1
    limit = app.extensions["translation_limit"]
    limit.history["inactive"] = [-100]
    assert limit.acquire("1", 4)
    assert post(client, auth).status_code == 429
    assert "inactive" not in limit.history
    limit.release("1")
    limit.history["1"] = [-100]
    assert post(client, auth).status_code == 200
    assert post(client, auth).status_code == 429
    assert not limit.active
    gemini.return_value.models.generate_content.assert_called_once()


def test_revocation_during_translation(client, auth, gemini):
    def revoke(**_kwargs):
        backend.AuthSession.query.update({"revoked_at": 1})
        backend.db.session.commit()
        return Mock(text=output())

    gemini.return_value.models.generate_content.side_effect = revoke
    response = post(client, auth)
    assert response.status_code == 401 and "result" not in response.json


@pytest.mark.parametrize(
    "price", ["1200 up", "USD 1200", "€1200", "1200+", "¥1201", "約1200"]
)
def test_ambiguous_or_inconsistent_price(price):
    parsed = backend.MenuPrice(currency="JPY", price_text=price, price_amount="1200")
    assert parsed.price_amount is None and parsed.price_text == price


@pytest.mark.parametrize("status", [200, 429])
def test_sdk_sends_one_structured_request(client, auth, monkeypatch, status):
    # Exercise real SDK serialization and retry behavior with a local transport.
    sent = []

    def send(_self, request, **_kwargs):
        sent.append(json.loads(request.content))
        body = {"error": {"message": "quota"}}
        if status == 200:
            body = {"candidates": [{"content": {"parts": [{"text": output()}]}}]}
        return httpx.Response(status, json=body, request=request)

    monkeypatch.setattr(httpx.Client, "send", send)
    monkeypatch.setattr(backend.genai, "Client", SDKClient)
    response = post(client, auth, [PNG] * 3)
    assert response.status_code == status
    assert len(sent) == 1
    payload = sent[0]
    assert "tools" not in payload and len(payload["contents"]) == 1
    assert len(payload["contents"][0]["parts"]) == 3
    assert "responseJsonSchema" in payload["generationConfig"]

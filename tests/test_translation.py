import io
import json
import struct
import zlib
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


def menu_output(sections):
    return json.dumps({
        "status": "complete", "source_language": "ja", "warnings": [],
        "result": {"sections": [
            dict(section, image_index=section.get("image_index", 0), other_text=section.get("other_text", []),
                 items=[dict({k: v for k, v in item.items() if not k.startswith("possible_")},
                             original_description=item.get("original_description"))
                        for item in section["items"]])
            for section in sections
        ]},
    })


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


@pytest.mark.parametrize("kind", [b"cHRM", b"gAMA"])
def test_corrupt_png_metadata_after_pixels(client, auth, app, gemini, kind):
    # A valid CRC lets verify() pass. The decoder only reads the short chunk during load().
    chunk = kind + b"\0"
    malformed = PNG[:-12] + struct.pack(">I", 1) + chunk + struct.pack(">I", zlib.crc32(chunk)) + PNG[-12:]
    response = post(client, auth, [malformed])
    assert response.status_code == 400 and response.json["code"] == "invalid_image"
    assert not app.extensions["translation_limit"].active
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
        {"original_name": None, "translated_name": None, "items": [dict(DISH)]},
    ]
    for section in sections:
        for item in section["items"]:
            item.update(possible_ingredients=[], possible_allergens=[])
    # Supply original evidence for the ingredient asserted by the public fixture.
    model_sections = [
        dict(section, items=[dict(item, original_declared_ingredients=["そば粉"]) for item in section["items"]])
        for section in sections
    ]
    gemini.return_value.models.generate_content.return_value.text = menu_output(model_sections)

    def rate(code, *, deadline):
        assert deadline > backend.time.monotonic()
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


def test_vertical_menu_keeps_each_column_and_repeated_dishes(client, auth, monkeypatch):
    def dish(name, translated, price, **extra):
        return dict(DISH, original_name=name, translated_name=translated, price_text=price,
                    price_amount=price, declared_ingredients=[], **extra)

    pork = dish("豚トロ", "豬頸肉", "780", original_description="大葉と梅肉ソース",
                description="搭配紫蘇與梅肉醬")
    sections = [
        {"original_name": "牛ホルモン", "translated_name": "牛內臟", "items": [
            dish("並ハツ", "普通牛舌", "580", description="無來源的介紹"),
        ]},
        {"original_name": "豚ホルモン", "translated_name": "豬內臟", "items": [
            pork, dish("コブクロ", "豬子宮", "480"),
        ]},
        {"original_name": "精肉系", "translated_name": "精肉類", "items": [
            dish("炙りカルビ", "炙烤牛肋肉", "899"),
            dish("タンすじ（塩・たれ）", "牛舌筋", "680"), dish("タン下塩", "牛舌下部肉", "580"),
        ]},
        {"image_index": 1, "original_name": None, "translated_name": None, "items": [pork]},
    ]
    sent = []

    def send(_self, request, **_kwargs):
        sent.append(json.loads(request.content))
        return httpx.Response(200, json={
            "candidates": [{"content": {"parts": [{"text": menu_output(sections)}]}}],
        })

    monkeypatch.setattr(httpx.Client, "send", send)
    monkeypatch.setattr(backend.genai, "Client", SDKClient)
    monkeypatch.setattr(backend, "get_twd_rate", lambda _, **kwargs: backend.ExchangeRate(0.21, "cache"))
    response = post(client, auth, [PNG, PNG], mode="menu")
    assert response.status_code == 200
    assert len(sent) == 1
    parts = sent[0]["contents"][0]["parts"]
    assert len(parts) == 2
    assert all(p["mediaResolution"]["level"] == "MEDIA_RESOLUTION_HIGH" for p in parts)
    prompt = sent[0]["systemInstruction"]["parts"][0]["text"]
    assert all(word in prompt for word in ("右往左", "同一欄", "並ハツ", "タンすじ", "コブクロ", "炙り"))
    schema = sent[0]["generationConfig"]["responseJsonSchema"]
    assert "full_translation" not in schema["properties"]
    assert "original_description" in schema["$defs"]["MenuItem"]["required"]
    data = response.json
    items = [item for group in data["result"]["sections"] for item in group["items"]]
    assert [(i["original_name"], i["price_text"]) for i in items] == [
        ("並ハツ", "580"), ("豚トロ", "780"), ("コブクロ", "480"), ("炙りカルビ", "899"),
        ("タンすじ（塩・たれ）", "680"), ("タン下塩", "580"), ("豚トロ", "780"),
    ]
    assert items[0]["translated_name"] == "普通牛心" and items[0]["description"] is None
    assert items[1]["description"] == "搭配紫蘇與梅肉醬"
    assert all(not item["possible_allergens"] for item in items)
    assert [line["original"] for line in data["full_translation"]] == [
        "牛ホルモン", "並ハツ 580", "（原文未辨識）", "豚ホルモン", "豚トロ 780", "大葉と梅肉ソース",
        "コブクロ 480", "精肉系", "炙りカルビ 899", "タンすじ（塩・たれ） 680", "タン下塩 580",
        "豚トロ 780", "大葉と梅肉ソース",
    ]
    assert data["full_translation"][2]["translation"] == "AI 未核實說明：無來源的介紹"
    assert data["full_translation"][-1]["image_index"] == 1


def test_menu_does_not_assign_meat_without_matching_category(client, auth, gemini):
    item = dict(DISH, original_name="並ハツ", translated_name="普通心臟", currency=None)
    section = {"original_name": None, "translated_name": None, "items": [item]}
    gemini.return_value.models.generate_content.return_value.text = menu_output([section])
    data = post(client, auth, mode="menu").json
    assert data["result"]["sections"][0]["items"][0]["translated_name"] == "普通心臟"


def test_menu_unconfirmed_name_and_price_are_not_invented(client, auth, gemini):
    item = dict(DISH, original_name=None, price_text=None, currency=None)
    section = {"original_name": None, "translated_name": "推測分類", "items": [item]}
    gemini.return_value.models.generate_content.return_value.text = menu_output([section])
    data = post(client, auth, mode="menu").json
    assert data["status"] == "partial" and data["warnings"] and not data["exchange_rates"]
    group = data["result"]["sections"][0]
    assert group["translated_name"] is None
    dish = group["items"][0]
    assert all(dish[k] is None for k in ("translated_name", "price_text", "price_amount", "currency"))


@pytest.mark.parametrize("missing", ["null", "absent"])
def test_missing_option_translation_preserves_menu(client, auth, gemini, missing):
    option = {"original_name": "大", "currency": "TWD", "price_text": "50元", "price_amount": "50"}
    if missing == "null":
        option["translated_name"] = None
    item = dict(DISH, currency=None, options=[option])
    section = {"original_name": None, "translated_name": None, "items": [item]}
    gemini.return_value.models.generate_content.return_value.text = menu_output([section])
    response = post(client, auth, mode="menu")
    assert response.status_code == 200
    data = response.json
    assert data["status"] == "partial" and data["warnings"]
    assert data["result"]["sections"][0]["items"][0]["options"] == [dict(option, translated_name=None)]
    assert data["full_translation"][-2] == {"image_index": 0, "original": "大 50元", "translation": "大 50元"}
    assert data["full_translation"][-1]["translation"] == "AI 未核實食材：蕎麥"


@pytest.mark.parametrize("empty", ["item", "items", "sections"])
def test_empty_menu_is_unreadable(client, auth, gemini, empty):
    item = dict(DISH, original_name=None, translated_name=None, price_text=None, price_amount=None,
                currency=None, declared_ingredients=[])
    section = {"original_name": None, "translated_name": None, "items": [item] if empty == "item" else []}
    gemini.return_value.models.generate_content.return_value.text = menu_output([] if empty == "sections" else [section])
    response = post(client, auth, mode="menu")
    assert response.status_code == 422 and response.json["code"] == "unreadable"


def test_menu_preserves_note_positions(client, auth, gemini):
    items = [dict(DISH, currency=None, original_declared_ingredients=["そば粉"]),
             dict(DISH, currency=None, original_name="うどん", translated_name="烏龍麵",
                  declared_ingredients=[])]
    notes = [
        dict(LINE, original="税別", translation="未稅", after_item=0),
        dict(LINE, original="冷", translation="冷食", after_item=1),
        dict(LINE, original="限定", translation="限定", after_item=1),
        dict(LINE, original="以上", translation="以上", after_item=2),
    ]
    section = {"original_name": "麺", "translated_name": "麵類", "items": items, "other_text": notes}
    generate = gemini.return_value.models.generate_content
    generate.return_value.text = menu_output([section])
    response = post(client, auth, mode="menu")
    assert response.status_code == 200
    schema = generate.call_args.kwargs["config"].response_json_schema
    assert "after_item" in schema["$defs"]["MenuNote"]["required"]
    lines = response.json["full_translation"]
    assert [line["original"] for line in lines] == [
        "麺", "税別", "そば ¥1,200", "そば粉", "冷", "限定", "うどん ¥1,200", "以上",
    ]
    assert [line["translation"] for line in lines] == [
        "麵類", "未稅", "蕎麥麵 ¥1,200", "標示食材：蕎麥", "冷食", "限定", "烏龍麵 ¥1,200", "以上",
    ]
    assert all("after_item" not in line for line in lines)


@pytest.mark.parametrize("with_dishes", [True, False])
def test_menu_keeps_note_only_sections_in_reading_order(client, auth, gemini, with_dishes):
    dish = dict(DISH, currency=None, price_amount=None, declared_ingredients=[],
                possible_ingredients=[], possible_allergens=[])
    normal = {"original_name": None, "translated_name": None, "items": [dish]}
    note = dict(LINE, original="税別", translation="未稅", after_item=0)
    empty = {"original_name": "備考", "translated_name": "備註", "items": [], "other_text": [note]}
    sections = [normal, empty, normal] if with_dishes else [empty]
    gemini.return_value.models.generate_content.return_value.text = menu_output(sections)
    response = post(client, auth, mode="menu")
    assert response.status_code == 200
    data = response.json
    assert data["status"] == "partial" and data["warnings"]
    assert data["result"]["sections"] == ([normal, normal] if with_dishes else [])
    expected = ["備考", "税別"]
    if with_dishes:
        expected = ["そば ¥1,200", *expected, "そば ¥1,200"]
    assert [line["original"] for line in data["full_translation"]] == expected


@pytest.mark.parametrize("name", [None, "  "])
def test_menu_filters_blank_dishes_without_moving_notes(client, auth, gemini, name):
    blank = dict(DISH, original_name=name, translated_name=None, price_text=None, price_amount=None,
                 currency=None, declared_ingredients=[])
    dish = dict(DISH, currency=None, declared_ingredients=[])
    detail = dict(blank, original_description="冷", description="冷食")
    note = dict(LINE, after_item=2)
    section = {"original_name": None, "translated_name": None, "items": [dish, blank, detail],
               "other_text": [note]}
    gemini.return_value.models.generate_content.return_value.text = menu_output([section])
    response = post(client, auth, mode="menu")
    assert response.status_code == 200
    data = response.json
    assert data["status"] == "partial"
    assert [item["original_name"] for item in data["result"]["sections"][0]["items"]] == ["そば", None]
    assert [line["original"] for line in data["full_translation"]] == ["そば ¥1,200", "お茶", "冷"]


def test_menu_details_keep_sources_and_exclude_inferences(client, auth, gemini):
    dish = dict(DISH, currency=None, original_declared_ingredients=["そば粉", "水"],
                declared_ingredients=["蕎麥粉", "水"], original_declared_allergens=["卵"],
                declared_allergens=["蛋"], original_notes=["冷のみ"], notes=["只供冷食"])
    section = {"original_name": "麺", "translated_name": "麵類", "items": [dish]}
    generate = gemini.return_value.models.generate_content
    generate.return_value.text = menu_output([section])
    response = post(client, auth, mode="menu")
    assert response.status_code == 200
    data = response.json
    assert data["status"] == "complete"
    assert [(line["original"], line["translation"]) for line in data["full_translation"]] == [
        ("麺", "麵類"), ("そば ¥1,200", "蕎麥麵 ¥1,200"), ("そば粉、水", "標示食材：蕎麥粉、水"),
        ("卵", "標示過敏原：蛋"), ("冷のみ", "備註：只供冷食"),
    ]
    item = data["result"]["sections"][0]["items"][0]
    assert not item["possible_ingredients"] and not item["possible_allergens"]
    assert not {"original_notes", "original_declared_ingredients", "original_declared_allergens"} & item.keys()
    assert set(data["full_translation"][-1]) == {"image_index", "original", "translation"}
    assert "original_notes" in generate.call_args.kwargs["config"].response_json_schema["$defs"]["MenuItem"]["properties"]


@pytest.mark.parametrize("heading", [None, "  ", "absent"])
def test_menu_missing_source_and_heading_are_explicit(client, auth, gemini, heading):
    dish = dict(DISH, currency=None, notes=["僅限午餐"], original_declared_allergens=["卵"])
    section = {"original_name": "麺", "translated_name": heading, "items": [dish]}
    if heading == "absent":
        del section["translated_name"]
    gemini.return_value.models.generate_content.return_value.text = menu_output([section])
    response = post(client, auth, mode="menu")
    assert response.status_code == 200
    data = response.json
    assert data["status"] == "partial" and any("分類" in warning for warning in data["warnings"])
    assert data["result"]["sections"][0]["original_name"] == "麺"
    assert data["full_translation"][0]["original"] == "麺"
    assert any(line["original"] == "卵" and "卵" in line["translation"] for line in data["full_translation"])
    assert any(line["translation"] == "AI 未核實備註：僅限午餐" and "原文" in line["original"]
               for line in data["full_translation"])


def test_menu_multiphoto_keeps_notes_and_source_only_details(client, auth, gemini):
    note = dict(LINE, after_item=0)
    first = {"original_name": " ", "translated_name": None, "items": [], "other_text": [note]}
    dish = dict(DISH, original_name=None, translated_name=None, price_text=None, price_amount=None,
                currency=None, original_notes=["冷のみ"], declared_ingredients=[" "])
    second = {"image_index": 1, "original_name": None, "translated_name": None, "items": [dish]}
    gemini.return_value.models.generate_content.return_value.text = menu_output([first, second])
    response = post(client, auth, [PNG, PNG], mode="menu")
    assert response.status_code == 200
    data = response.json
    assert data["status"] == "partial" and data["warnings"]
    assert [(line["image_index"], line["original"]) for line in data["full_translation"]] == [
        (0, "お茶"), (1, "冷のみ"),
    ]
    assert "冷のみ" in data["full_translation"][1]["translation"]
    assert data["result"]["sections"][0]["items"][0]["notes"] == ["冷のみ（譯文未辨識）"]
    assert data["result"]["sections"][0]["items"][0]["declared_ingredients"] == []


@pytest.mark.parametrize(("source", "translated", "expected"), [
    (["卵", " "], [" ", "乳"], ["標示過敏原：卵（譯文未辨識）", "AI 未核實過敏原：乳"]),
    (["卵", "乳"], ["乳"], ["標示過敏原：卵、乳（譯文未辨識）", "AI 未核實過敏原：乳"]),
])
def test_menu_missing_detail_positions_do_not_shift(client, auth, gemini, source, translated, expected):
    dish = dict(DISH, currency=None, declared_ingredients=[], original_declared_allergens=source,
                declared_allergens=translated)
    section = {"original_name": None, "translated_name": None, "items": [dish]}
    gemini.return_value.models.generate_content.return_value.text = menu_output([section])
    data = post(client, auth, mode="menu").json
    assert data["status"] == "partial" and data["warnings"]
    lines = data["full_translation"][1:]
    assert [line["translation"] for line in lines] == expected
    assert lines[0]["original"] == "、".join(v for v in source if v.strip())
    assert lines[1]["original"] == "（原文未辨識）"
    item = data["result"]["sections"][0]["items"][0]
    assert item["declared_allergens"] == [f"{v}（譯文未辨識）" for v in source if v.strip()]
    assert item["possible_allergens"] == ["乳"]


@pytest.mark.parametrize("missing", [None, " "])
def test_menu_preserves_untranslated_note_and_skips_blank_note(client, auth, gemini, missing):
    notes = [dict(LINE, after_item=0, original="税別", translation=missing),
             dict(LINE, after_item=0, original=missing, translation=missing)]
    dish = dict(DISH, currency=None, declared_ingredients=[])
    section = {"original_name": None, "items": [dish], "other_text": notes}
    gemini.return_value.models.generate_content.return_value.text = menu_output([section])
    response = post(client, auth, mode="menu")
    assert response.status_code == 200
    assert response.json["status"] == "partial"
    assert [line["original"] for line in response.json["full_translation"]] == ["税別", "そば ¥1,200"]
    assert "税別" in response.json["full_translation"][0]["translation"]


def test_menu_keeps_nonempty_option_and_ignores_blank_price(client, auth, gemini):
    option = {"original_name": "大", "translated_name": "大份", "price_text": " ", "price_amount": " ",
              "currency": " "}
    dish = dict(DISH, currency=None, declared_ingredients=[], options=[option, dict(option, original_name=" ",
                                                                                      translated_name=" ")])
    section = {"original_name": None, "translated_name": None, "items": [dish]}
    gemini.return_value.models.generate_content.return_value.text = menu_output([section])
    data = post(client, auth, mode="menu").json
    assert data["status"] == "partial"
    assert data["result"]["sections"][0]["items"][0]["options"] == [
        dict(option, price_text=None, price_amount=None, currency=None),
    ]


def test_menu_keeps_option_price_when_name_is_blank(client, auth, gemini):
    option = {"original_name": " ", "translated_name": None, "price_text": "50元", "price_amount": "50",
              "currency": "TWD"}
    dish = dict(DISH, currency=None, declared_ingredients=[], options=[option])
    section = {"original_name": None, "translated_name": None, "items": [dish]}
    gemini.return_value.models.generate_content.return_value.text = menu_output([section])
    data = post(client, auth, mode="menu").json
    assert data["status"] == "partial"
    assert data["full_translation"][-1]["original"] == "50元"
    assert data["result"]["sections"][0]["items"][0]["options"][0]["price_amount"] == "50"


def test_menu_unverified_text_is_labeled_outside_confirmed_fields(client, auth, gemini):
    dish = dict(DISH, original_name=None, translated_name="蕎麥麵", price_text=None, price_amount=None,
                currency=None, declared_ingredients=[], description="限午餐")
    section = {"original_name": None, "translated_name": None, "items": [dish]}
    gemini.return_value.models.generate_content.return_value.text = menu_output([section])
    data = post(client, auth, mode="menu").json
    assert data["status"] == "partial"
    assert data["result"]["sections"] == []
    assert [line["translation"] for line in data["full_translation"]] == [
        "AI 未核實菜名：蕎麥麵", "AI 未核實說明：限午餐",
    ]
    assert all(line["original"] == "（原文未辨識）" for line in data["full_translation"])


@pytest.mark.parametrize(("index", "page"), [(-1, 0), (2, 0), (0, 1)])
def test_menu_rejects_invalid_note_positions(client, auth, gemini, index, page):
    note = dict(LINE, after_item=index, image_index=page)
    section = {"original_name": None, "translated_name": None, "items": [DISH], "other_text": [note]}
    gemini.return_value.models.generate_content.return_value.text = menu_output([section])
    response = post(client, auth, mode="menu")
    assert response.status_code == 422 and response.json["code"] == "invalid_result"


@pytest.mark.parametrize("pages", [[1], [1, 0]])
def test_menu_rejects_invalid_page_order(client, auth, gemini, pages):
    sections = [{"original_name": None, "translated_name": None, "image_index": page, "items": [DISH]}
                for page in pages]
    gemini.return_value.models.generate_content.return_value.text = menu_output(sections)
    response = post(client, auth, [PNG] * len(pages), mode="menu")
    assert response.status_code == 422 and response.json["code"] == "invalid_result"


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
        (errors.ClientError(400, {"error": {"message": "secret"}}), 503, "ai_unavailable"),
        (errors.ClientError(401, {"error": {"message": "secret"}}), 503, "ai_unavailable"),
        (errors.ServerError(504, {"error": {"message": "secret"}}), 504, "timeout"),
        (errors.ServerError(503, {"error": {"status": "RESOURCE_EXHAUSTED", "message": "secret"}}),
         503, "ai_unavailable"),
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
        (RuntimeError("secret"), 503, "ai_unavailable"),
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
    assert "gemini feature=product" in caplog.text and "retries=0" in caplog.text
    generate.assert_called_once()


@pytest.mark.parametrize(("mode", "status"), [("product", 503), ("menu", 502)])
def test_translation_recovers_from_transient_unavailability(client, auth, gemini, monkeypatch, caplog, mode, status):
    sleep = Mock()
    monkeypatch.setattr(backend.time, "sleep", sleep)
    generate = gemini.return_value.models.generate_content
    if mode == "menu":
        generate.return_value.text = menu_output([
            {"original_name": None, "translated_name": None, "items": [dict(DISH, currency=None)]},
        ])
    generate.side_effect = [
        errors.ServerError(status, {"error": {"status": "UNAVAILABLE", "message": "secret"}}),
        generate.return_value,
    ]
    response = post(client, auth, mode=mode)
    assert response.status_code == 200
    assert generate.call_count == 2
    sleep.assert_called_once_with(0.25)
    assert f"gemini feature={mode} code={status} elapsed_ms=" in caplog.text
    assert f"gemini feature={mode} code=200 elapsed_ms=" in caplog.text and "retries=1" in caplog.text
    assert [record.levelname for record in caplog.records if record.name.endswith(".gemini")] == ["WARNING", "INFO"]
    assert "test-gemini-api-key" not in caplog.text
    assert "secret" not in caplog.text
    assert all(call.kwargs["http_options"].retry_options.attempts == 1 for call in gemini.call_args_list)


def test_translation_retry_respects_shared_deadline(app, gemini, monkeypatch, caplog):
    monkeypatch.setattr(backend, "verify_jwt_in_request", Mock())
    clock = Mock()
    clock.monotonic.side_effect = [100, 101, 110, 110, 110.25, 113, 113]
    monkeypatch.setattr(backend, "time", clock)
    generate = gemini.return_value.models.generate_content
    generate.side_effect = errors.ServerError(503, {"error": {"message": "secret"}})
    with app.app_context():
        ai = backend.GeminiRequest("product")
        with pytest.raises(errors.ServerError):
            ai.generate("secret", model="test", contents=[], config=None)
    assert [call.kwargs["http_options"].timeout for call in gemini.call_args_list] == [29000, 19750]
    assert "elapsed_ms=13000 retries=1" in caplog.text
    assert "secret" not in caplog.text


@pytest.mark.parametrize("times, waits", [
    ([100, 101, 126, 126], 0),
    ([100, 101, 124.7, 124.7, 125.35], 1),
])
def test_translation_does_not_retry_with_insufficient_time(app, gemini, monkeypatch, times, waits):
    monkeypatch.setattr(backend, "verify_jwt_in_request", Mock())
    clock = Mock()
    clock.monotonic.side_effect = times
    monkeypatch.setattr(backend, "time", clock)
    generate = gemini.return_value.models.generate_content
    generate.side_effect = errors.ServerError(503, {"error": {"message": "secret"}})
    with app.app_context():
        ai = backend.GeminiRequest("product")
        with pytest.raises(errors.ServerError):
            ai.generate("secret", model="test", contents=[], config=None)
    generate.assert_called_once()
    assert clock.sleep.call_count == waits


def test_retry_keeps_single_flight_and_counts_one_operation(client, app, auth, gemini, monkeypatch):
    responses = []
    monkeypatch.setattr(backend.time, "sleep", lambda _: responses.append(post(client, auth)))
    generate = gemini.return_value.models.generate_content
    generate.side_effect = [errors.ServerError(503, {"error": {}}), generate.return_value]
    assert post(client, auth).status_code == 200
    assert [response.status_code for response in responses] == [429]
    assert generate.call_count == 2
    limit = app.extensions["translation_limit"]
    assert len(limit.history["1"]) == 1 and not limit.active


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


@pytest.mark.parametrize("transient", [False, True])
def test_revocation_during_translation(client, auth, gemini, monkeypatch, transient):
    monkeypatch.setattr(backend.time, "sleep", Mock())

    def revoke(**_kwargs):
        backend.AuthSession.query.update({"revoked_at": 1})
        backend.db.session.commit()
        if transient:
            raise errors.ServerError(503, {"error": {"message": "secret"}})
        return Mock(text=output())

    gemini.return_value.models.generate_content.side_effect = revoke
    response = post(client, auth)
    assert response.status_code == 401 and "result" not in response.json
    gemini.return_value.models.generate_content.assert_called_once()


@pytest.mark.parametrize(
    "price", ["1200 up", "USD 1200", "€1200", "1200+", "¥1201", "約1200"]
)
def test_ambiguous_or_inconsistent_price(price):
    parsed = backend.MenuPrice(currency="JPY", price_text=price, price_amount="1200")
    assert parsed.price_amount is None and parsed.price_text == price


@pytest.mark.parametrize(("text", "amount", "expected"), [
    ("€12,50", "12.50", "12.50"),
    ("1.234,56 €", "1234.56", "1234.56"),
    ("12,5 EUR", "12.5", "12.5"),
    ("€1,234.56", "1234.56", "1234.56"),
    ("€1,234,567", "1234567", "1234567"),
    ("€1,200", "1200", None),
    ("€1.200", "1.200", None),
    ("€12,50", "1250", None),
    ("€12,50–15,50", "12.50", None),
    ("€12,50 USD", "12.50", None),
])
def test_euro_price_formats(text, amount, expected):
    parsed = backend.MenuPrice(currency="EUR", price_text=text, price_amount=amount)
    assert parsed.price_amount == expected and parsed.price_text == text


@pytest.mark.parametrize("mode", ["product", "menu"])
@pytest.mark.parametrize("status, expected, count", [
    (200, 200, 1), (429, 429, 1), (503, 503, 2), (504, 504, 1), (307, 503, 1),
])
def test_sdk_sends_only_expected_structured_requests(client, auth, monkeypatch, caplog, mode, status, expected, count):
    # Exercise real SDK serialization and retry behavior with a local transport.
    sent = []

    def send(request):
        sent.append(json.loads(request.content))
        body = {"error": {"message": "secret"}}
        if status == 200:
            result = output() if mode == "product" else menu_output([
                {"original_name": None, "translated_name": None, "items": [dict(DISH, currency=None)]},
            ])
            body = {"candidates": [{"content": {"parts": [{"text": result}]}}]}
        return httpx.Response(status, json=body, headers={"Location": "https://example.invalid/"})

    def local_client(*, api_key, http_options):
        http_options.client_args["transport"] = httpx.MockTransport(send)
        return SDKClient(api_key=api_key, http_options=http_options)

    monkeypatch.setattr(backend.genai, "Client", local_client)
    monkeypatch.setattr(backend.time, "sleep", Mock())
    response = post(client, auth, [PNG] * 3, mode=mode)
    assert response.status_code == expected
    assert len(sent) == count
    assert "secret" not in caplog.text and "test-gemini-api-key" not in caplog.text
    if status != 200:
        assert f"gemini feature={mode} code={status} elapsed_ms=" in caplog.text
        assert f"retries={count - 1}" in caplog.text
    payload = sent[0]
    assert "tools" not in payload and len(payload["contents"]) == 1
    assert len(payload["contents"][0]["parts"]) == 3
    assert "responseJsonSchema" in payload["generationConfig"]

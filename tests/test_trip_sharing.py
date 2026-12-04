INVITE_CODE = "test-invite-code"


def register_and_login(client, email):
    registration = client.post(
        "/api/register",
        json={
            "email": email,
            "password": "safe-password",
            "invite_code": INVITE_CODE,
        },
    )
    assert registration.status_code == 201

    login = client.post(
        "/api/login",
        json={"email": email, "password": "safe-password"},
    )
    assert login.status_code == 200
    return {"Authorization": f"Bearer {login.get_json()['access_token']}"}


def create_trip(client, headers):
    response = client.post(
        "/api/trips",
        headers=headers,
        json={
            "title": "分享測試行程",
            "start_date": "2026-01-01",
            "end_date": "2026-01-03",
        },
    )
    assert response.status_code == 201
    return response.get_json()["id"]


def generate_share_token(client, owner_headers, trip_id, role):
    response = client.post(
        "/api/trips/generate-share",
        headers=owner_headers,
        json={"trip_id": trip_id, "role": role},
    )
    assert response.status_code == 200
    return response.get_json()["share_token"]


def accept_share(client, headers, token):
    return client.post(
        "/api/trips/accept-share",
        headers=headers,
        json={"share_token": token},
    )


def test_recipient_can_accept_a_viewer_share_link(client):
    owner_headers = register_and_login(client, "owner@example.com")
    recipient_headers = register_and_login(client, "recipient@example.com")
    trip_id = create_trip(client, owner_headers)
    token = generate_share_token(client, owner_headers, trip_id, "viewer")

    accept_response = accept_share(client, recipient_headers, token)
    trips_response = client.get("/api/trips", headers=recipient_headers)

    assert accept_response.status_code == 200
    assert accept_response.get_json()["role"] == "viewer"
    assert trips_response.status_code == 200
    assert trips_response.get_json() == [
        {
            "id": trip_id,
            "title": "👥 分享測試行程",
            "start_date": "2026-01-01",
            "end_date": "2026-01-03",
            "role": "viewer",
        }
    ]


def test_shared_title_preserves_user_emoji(client):
    owner_headers = register_and_login(client, 'emoji-owner@example.invalid')
    recipient_headers = register_and_login(client, 'emoji-viewer@example.invalid')
    response = client.post('/api/trips', headers=owner_headers, json={
        'title': '👥 花🌸', 'start_date': '2026-01-01', 'end_date': '2026-01-02'})
    token = generate_share_token(client, owner_headers, response.json['id'], 'viewer')
    assert accept_share(client, recipient_headers, token).status_code == 200
    assert client.get('/api/trips', headers=recipient_headers).json[0]['title'] == '👥 👥 花🌸'


def test_accepting_the_same_link_twice_keeps_one_member(client):
    owner_headers = register_and_login(client, "owner@example.com")
    recipient_headers = register_and_login(client, "recipient@example.com")
    token = generate_share_token(client, owner_headers, create_trip(client, owner_headers), "viewer")

    first_response = accept_share(client, recipient_headers, token)
    second_response = accept_share(client, recipient_headers, token)
    trips_response = client.get("/api/trips", headers=recipient_headers)

    assert first_response.status_code == 200
    assert second_response.status_code == 200
    assert second_response.json['role'] == 'viewer'
    assert len(trips_response.get_json()) == 1


def test_share_link_allows_multiple_accounts(client):
    owner = register_and_login(client, 'multiple-owner@example.com')
    first = register_and_login(client, 'multiple-first@example.com')
    second = register_and_login(client, 'multiple-second@example.com')
    trip_id = create_trip(client, owner)
    token = generate_share_token(client, owner, trip_id, 'viewer')
    assert accept_share(client, first, token).status_code == 200
    assert accept_share(client, second, token).status_code == 200
    assert len(client.get(f'/api/trips/{trip_id}/members', headers=owner).json['members']) == 3


def test_a_new_share_link_cannot_upgrade_a_recipient_to_editor(client):
    owner_headers = register_and_login(client, "owner@example.com")
    recipient_headers = register_and_login(client, "recipient@example.com")
    trip_id = create_trip(client, owner_headers)
    viewer_token = generate_share_token(client, owner_headers, trip_id, "viewer")
    editor_token = generate_share_token(client, owner_headers, trip_id, "editor")

    accept_share(client, recipient_headers, viewer_token)
    upgrade_response = accept_share(client, recipient_headers, editor_token)
    trips_response = client.get("/api/trips", headers=recipient_headers)

    assert upgrade_response.status_code == 200
    assert upgrade_response.json['role'] == 'viewer'
    assert trips_response.get_json()[0]["role"] == "viewer"


def test_non_owner_and_invalid_tokens_are_rejected(client):
    owner_headers = register_and_login(client, "owner@example.com")
    other_headers = register_and_login(client, "other@example.com")
    trip_id = create_trip(client, owner_headers)

    generate_response = client.post(
        "/api/trips/generate-share",
        headers=other_headers,
        json={"trip_id": trip_id, "role": "viewer"},
    )
    accept_response = accept_share(client, other_headers, "not-a-valid-token")

    assert generate_response.status_code == 403
    assert accept_response.status_code == 400


def test_share_role_must_be_viewer_or_editor(client):
    owner_headers = register_and_login(client, "owner@example.com")
    trip_id = create_trip(client, owner_headers)

    response = client.post(
        "/api/trips/generate-share",
        headers=owner_headers,
        json={"trip_id": trip_id, "role": "administrator"},
    )

    assert response.status_code == 400


def test_member_permissions_and_invitation_revocation(client):
    owner = register_and_login(client, 'manage-owner@example.com')
    editor = register_and_login(client, 'manage-editor@example.com')
    viewer = register_and_login(client, 'manage-viewer@example.com')
    outsider = register_and_login(client, 'manage-outsider@example.com')
    trip_id = create_trip(client, owner)
    assert accept_share(client, editor, generate_share_token(client, owner, trip_id, 'editor')).status_code == 200
    assert accept_share(client, viewer, generate_share_token(client, owner, trip_id, 'viewer')).status_code == 200
    base = f'/api/trips/{trip_id}/members'
    members = client.get(base, headers=owner).json['members']
    ids = {member['role']: member['id'] for member in members}
    assert client.get(base, headers=editor).status_code == 200
    assert client.get(base, headers=viewer).status_code == 403
    assert client.get(base, headers=outsider).status_code == 403
    assert client.post('/api/trips/generate-share', headers=editor, json={'trip_id': trip_id, 'role': 'editor'}).status_code == 403
    assert client.patch(f"{base}/{ids['editor']}", headers=editor, json={'role': 'viewer'}).status_code == 403
    assert client.delete(f"{base}/{ids['owner']}", headers=editor).status_code == 403
    old_invite = generate_share_token(client, editor, trip_id, 'viewer')
    assert client.patch(f"{base}/{ids['editor']}", headers=owner, json={'role': 'viewer'}).status_code == 200
    assert accept_share(client, outsider, old_invite).status_code == 400
    assert client.post('/api/items', headers=editor, json={'trip_id': trip_id, 'content': 'blocked', 'day_number': 1}).status_code == 403
    assert client.delete(f"{base}/{ids['viewer']}", headers=editor).status_code == 403
    assert client.delete(f"{base}/{ids['viewer']}", headers=owner).status_code == 200
    assert client.get('/api/items', headers=viewer, query_string={'trip_id': trip_id}).status_code == 403


def test_editor_can_remove_viewer_and_revoke_own_invitation(client):
    owner = register_and_login(client, 'owner-e@example.com')
    editor = register_and_login(client, 'editor-e@example.com')
    viewer = register_and_login(client, 'viewer-e@example.com')
    outsider = register_and_login(client, 'outsider-e@example.com')
    trip_id = create_trip(client, owner)
    accept_share(client, editor, generate_share_token(client, owner, trip_id, 'editor'))
    accept_share(client, viewer, generate_share_token(client, owner, trip_id, 'viewer'))
    old = generate_share_token(client, owner, trip_id, 'viewer')
    mine = generate_share_token(client, editor, trip_id, 'viewer')
    listing = client.get(f'/api/trips/{trip_id}/members', headers=editor).json
    viewer_id = next(m['id'] for m in listing['members'] if m['email'] == 'viewer-e@example.com')
    owner_inv = next(i for i in listing['invitations'] if i['can_revoke'] is False)
    own_inv = next(i for i in listing['invitations'] if i['can_revoke'] is True)
    path = f'/api/trips/{trip_id}/invitations/'
    assert client.delete(path + str(owner_inv['id']), headers=editor).status_code == 403
    assert client.delete(path + str(own_inv['id']), headers=editor).status_code == 200
    assert accept_share(client, outsider, mine).status_code == 400
    assert client.delete(f'/api/trips/{trip_id}/members/{viewer_id}', headers=editor).status_code == 200
    assert accept_share(client, viewer, old).status_code == 400


def test_expired_and_legacy_invitation_rejected(client, app):
    from datetime import datetime, timedelta, timezone

    from app import TripInvitation, db

    owner = register_and_login(client, 'expiry-owner@example.com')
    viewer = register_and_login(client, 'expiry-viewer@example.com')
    trip_id = create_trip(client, owner)
    token = generate_share_token(client, owner, trip_id, 'viewer')
    with app.app_context():
        invitation = TripInvitation.query.one()
        assert invitation.token_hash != token
        invitation.expires_at = datetime.now(timezone.utc).replace(tzinfo=None) - timedelta(seconds=1)  # noqa: UP017 - Python 3.10
        db.session.commit()
    assert accept_share(client, viewer, token).status_code == 400
    assert accept_share(client, viewer, 'legacy.signed.token').status_code == 400


def test_removal_revokes_socket_room_without_logging_out(client, app):
    from app import socketio

    owner = register_and_login(client, 'socket-owner@example.com')
    viewer = register_and_login(client, 'socket-viewer@example.com')
    trip_id = create_trip(client, owner)
    assert accept_share(client, viewer, generate_share_token(client, owner, trip_id, 'viewer')).status_code == 200
    sock = socketio.test_client(app, auth={'token': viewer['Authorization'].split()[1]})
    assert sock.emit('join_trip', {'trip_id': trip_id}, callback=True)['ok']
    viewer_id = next(m['id'] for m in client.get(f'/api/trips/{trip_id}/members', headers=owner).json['members'] if m['role'] == 'viewer')
    assert client.delete(f'/api/trips/{trip_id}/members/{viewer_id}', headers=owner).status_code == 200
    assert any(event['name'] == 'access_revoked' for event in sock.get_received())
    assert sock.is_connected()
    assert not sock.emit('join_trip', {'trip_id': trip_id}, callback=True)['ok']
    from app import emit_trip_update
    with app.app_context():
        emit_trip_update('expenses_updated', {'trip_id': trip_id}, trip_id)
    assert not any(event['name'] == 'expenses_updated' for event in sock.get_received())
    assert client.get('/api/trips', headers=viewer).status_code == 200
    sock.disconnect()

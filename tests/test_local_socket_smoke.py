import pytest

from verify.local_socket_smoke import checked_response


class Response:
    def __init__(self, status, data):
        self.status_code = status
        self.data = data

    def json(self):
        if isinstance(self.data, ValueError):
            raise self.data
        return self.data


def test_checked_response_returns_field_after_success():
    assert checked_response(Response(201, {'id': 7}), 201, 'create trip', 'id') == 7


def test_checked_response_reports_safe_error_and_status():
    with pytest.raises(AssertionError, match='HTTP 401, expected 201; Token has been revoked'):
        checked_response(Response(401, {'msg': 'Token has been revoked'}), 201, 'create trip', 'id')


@pytest.mark.parametrize('body', [{'error': 'secret-token-value'}, ValueError('secret-token-value')])
def test_checked_response_redacts_untrusted_error(body):
    with pytest.raises(AssertionError) as error:
        checked_response(Response(500, body), 201, 'create trip', 'id')
    assert 'HTTP 500' in str(error.value)
    assert 'secret-token-value' not in str(error.value)


def test_checked_response_reports_missing_field_without_body():
    with pytest.raises(AssertionError, match='HTTP 201, missing expected field id') as error:
        checked_response(Response(201, {'access_token': 'secret-token-value'}), 201, 'create trip', 'id')
    assert 'secret-token-value' not in str(error.value)

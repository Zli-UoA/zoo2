"""Pin scratch database tests to a validated loopback connection."""
import os
from urllib.parse import parse_qsl, quote, unquote, urlencode, urlsplit, urlunsplit


def local_test_connection(raw_url, database, *, application_name=None):
    url = urlsplit(raw_url)
    hosts = {"localhost": "127.0.0.1", "127.0.0.1": "127.0.0.1", "::1": "[::1]"}
    options = parse_qsl(url.query, keep_blank_values=True)
    port = url.port
    if (url.scheme not in {"postgres", "postgresql"} or url.hostname not in hosts or port == 0
            or url.path != f"/{database}" or url.fragment
            or any(key != "sslmode" for key, _ in options) or len(options) > 1):
        raise SystemExit(f"Use a loopback PostgreSQL URL for {database} with only optional sslmode")
    userinfo = ""
    if url.username is not None:
        userinfo = quote(unquote(url.username), safe="")
        if url.password is not None:
            userinfo += ":" + quote(unquote(url.password), safe="")
        userinfo += "@"
    address = f"{userinfo}{hosts[url.hostname]}:{port or 5432}"
    if application_name is not None:
        options.append(("application_name", application_name))
    validated = urlunsplit((url.scheme, address, url.path, urlencode(options), ""))
    # libpq and Atlas's PostgreSQL driver both honor connection parameters
    # inherited from the environment, including alternate host addresses.
    env = {key: value for key, value in os.environ.items() if not key.startswith("PG")}
    return validated, env

"""Which ACME server would `certbot certonly <args>` use, and which accounts does
it hold there?

Usage: python3 certbot_account.py -- <certbot arguments, without the program name>

Prints one JSON object on stdout:

  {"server": "<directory URL>", "accounts_dir": "<path>",
   "accounts": ["<id>", ...],                 # accounts Certbot can load there
   "unusable": [{"id": "<name>", "error": "<reason>"}, ...]}

or, when Certbot itself rejects the arguments or configuration:

  {"error": "certbot-config", "detail": "<Certbot's message>"}

Called by issuance_account.js before a certificate is requested, so that the
account `certonly` uses is chosen explicitly (`--account`) instead of by
Certbot, which cannot choose between several accounts of one server
non-interactively ("Please choose an account").

The server is derived by Certbot's own argument parser, with the arguments
`certonly` will receive. That parser is the only complete answer: it applies
`--staging`, and the `server` setting of /etc/letsencrypt/cli.ini and
$XDG_CONFIG_HOME/letsencrypt/cli.ini, with Certbot's own precedence and
conflict rules. Verified against the pinned Certbot 5.10.0, where parsing has
no side effects. Accounts are loaded with Certbot's own account storage, the
same code `certonly --account <id>` uses, one directory at a time.

Read-only. Nothing here registers an account, writes a file or contacts the CA:
the account storage is only constructed when the server's account directory
already exists, and only directories are loaded, so Certbot's ACMEv1-to-v2
account-linking code (which can create symlinks) is never reached.

Never prints file contents. A load failure is reported by exception type only,
because some exception messages quote the data they could not parse — and
private_key.json is the account key.

Uses certbot._internal APIs, which are not a public interface. That is safe
only because the image pins one exact Certbot package (see the Dockerfile);
bumping it means re-running the account tests in
tests/integration/letsencrypt-account-restore.sh first.
"""

import json
import os
import sys


def emit(result):
    sys.stdout.write(json.dumps(result) + "\n")
    return 0


def main(argv):
    if "--" not in argv:
        sys.stderr.write("usage: certbot_account.py -- <certbot arguments>\n")
        return 2
    certbot_args = argv[argv.index("--") + 1:]

    from certbot import errors
    from certbot._internal import account, cli
    from certbot._internal.plugins import disco

    try:
        config = cli.prepare_and_parse_args(disco.PluginsRegistry.find_all(), certbot_args)
    except errors.Error as err:
        # A configuration Certbot itself refuses, such as --staging together
        # with a custom server: certonly would stop with the same message.
        return emit({"error": "certbot-config", "detail": str(err)})

    accounts_dir = config.accounts_dir
    result = {"server": config.server, "accounts_dir": accounts_dir, "accounts": [], "unusable": []}

    try:
        names = sorted(os.listdir(accounts_dir))
    except FileNotFoundError:
        return emit(result)

    if not names:
        return emit(result)

    storage = account.AccountFileStorage(config)
    for name in names:
        if not os.path.isdir(os.path.join(accounts_dir, name)):
            result["unusable"].append({"id": name, "error": "not a directory"})
            continue
        try:
            loaded = storage.load(name)
        except Exception as err:  # pylint: disable=broad-except
            result["unusable"].append({"id": name, "error": type(err).__name__})
            continue
        # Certbot records the id derived from the account key, not the
        # directory name, in a new lineage's renewal config; a directory whose
        # name differs would make that lineage unrenewable.
        if loaded.id != name:
            result["unusable"].append({"id": name, "error": "directory name does not match the account key"})
            continue
        result["accounts"].append(name)

    return emit(result)


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))

"""Retire trusted sessions on a quiescent pilot installation or restored snapshot."""

import argparse
from pathlib import Path

from pilot_serving_mounts import run_session_policy


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state", type=Path, required=True)
    parser.add_argument("--image", required=True)
    parser.add_argument("--database-container", required=True)
    parser.add_argument("--verify-only", action="store_true")
    args = parser.parse_args()
    run_session_policy(args.state, args.image, args.database_container, apply=not args.verify_only)
    print("Trusted-session fence verified." if args.verify_only else "Trusted-session fence applied.")

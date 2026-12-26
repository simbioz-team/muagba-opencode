#!/usr/bin/env python3
"""Compatibility entrypoint for the Claude transcript usage summarizer."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from usage.agent_usage import main, summarize as summarize  # noqa: E402


if __name__ == "__main__":
    main()

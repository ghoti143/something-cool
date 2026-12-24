#!/usr/bin/env python3
"""Entry point: python3 plot.py --help"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "src"))
from plotter.cli import main  # noqa: E402

if __name__ == "__main__":
    sys.exit(main())

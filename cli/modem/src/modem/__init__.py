"""Modem: send any file as sound, and get the exact bytes back."""
from .channel import simulate
from .rx import ReceiveError, demodulate
from .tx import modulate, nominal_bps

__all__ = ["modulate", "demodulate", "simulate", "nominal_bps", "ReceiveError"]
__version__ = "1.0"

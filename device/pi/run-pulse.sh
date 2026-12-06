#!/bin/bash
# Starts (or restarts) the Pulse service on this Pi and leaves it running. Extra arguments are passed on,
# for example: ./run-pulse.sh --gpio 17,27,22
cd "$HOME/pulse-lab/device/pi" || exit 1
for pid in $(pgrep -f "python pulse_[d]evice.py"); do kill "$pid"; done
sleep 1
. .venv/bin/activate
setsid nohup python pulse_device.py --sensor /dev/ttyUSB0 "$@" > "$HOME/pulse-service.log" 2>&1 < /dev/null &
sleep 8
if pgrep -f "python pulse_[d]evice.py" > /dev/null; then
  echo "service running with: --sensor /dev/ttyUSB0 $*"
else
  echo "service NOT running"
fi
grep -v "^W0000\|^I0000\|InitGoogle\|engine_factory\|Source Location" "$HOME/pulse-service.log" | tail -8

#!/bin/bash
# Restarts the Pulse service on this Pi with the given extra arguments, and remembers them for the
# next start (the service also starts by itself when the Pi is powered on: pulse.service).
#   ./run-pulse.sh                    camera and hand unit
#   ./run-pulse.sh --gpio 17,27,22    with the two lamps
echo "PULSE_ARGS=$*" > "$HOME/pulse-args.env"
if systemctl list-unit-files pulse.service > /dev/null 2>&1 && sudo -n true 2> /dev/null; then
  : > "$HOME/pulse-service.log"
  sudo -n systemctl restart pulse
else
  # No service installed (or no sudo): run it by hand, detached from this terminal.
  cd "$HOME/pulse-lab/device/pi" || exit 1
  for pid in $(pgrep -f "python pulse_[d]evice.py"); do kill "$pid"; done
  sleep 1
  . .venv/bin/activate
  setsid nohup python pulse_device.py --sensor /dev/ttyUSB0 "$@" > "$HOME/pulse-service.log" 2>&1 < /dev/null &
fi
sleep 8
if pgrep -f "python pulse_[d]evice.py" > /dev/null; then
  echo "service running with: --sensor /dev/ttyUSB0 $*"
else
  echo "service NOT running"
fi
grep -v "^W0000\|^I0000\|^INFO\|InitGoogle\|engine_factory\|Source Location" "$HOME/pulse-service.log" | tail -8

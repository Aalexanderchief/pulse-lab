# Simulated attackers

Every attacker is labelled "Simulated attacker" on the check screen. Two need no files at all.

| Attacker | Where | What it shows | What it needs |
|---|---|---|---|
| A still photo of you | Demo controls, "Who is in front of the camera" | A face with no pulse that never blinks or follows an instruction: the check fails | Nothing: it holds one frame of the live camera |
| A changed verdict | Demo controls, Strong check | The browser turns a failed verdict into "pass, 99": the server answers `bad-signature` | A connected device |
| The last accepted verdict, sent again | Demo controls, Strong check, after one passed check | A real, signed pass from an earlier check: the server answers `bad-signature`, because every check gets a new one-time code | A connected device and one passed check since the page loaded |
| The hand unit on the table | No setting: put it down | A pulse wire with nobody holding the unit: "the hand unit lay still", the pulse does not count | The hand unit |
| A replay of a real person | Demo controls, "Who is in front of the camera" | A recording has a real pulse but blinks at the recorded moments, not at this check's flashes | `replay.json` and `replay.webm` here: run a check as a human, press "Save this run as the replay attacker", move the two downloads into this folder |
| A generated face | Demo controls, "Who is in front of the camera" | A face video with no pulse | `fake.mp4` here: any AI face video, 30 s or longer, face toward the camera |

The recording files are git-ignored. Share them between laptops by hand. A deployed site only has
them if they were in this folder when it was deployed.

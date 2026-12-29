# companion-module-sony-bravia-simpleip

This is a Companion module for controlling Sony Bravia TVs using the Simple IP protocol.

## 1.3.3

- Fix buttons saved by older versions not being converted in the released module
- Set Mute State and Set Picture Mute State accept expressions again, as in 1.2.0
- Expressions that return the old numeric key and input codes work again
- Read the volume, input and mute state when the TV turns on, also with polling off
- Stop showing Muted after a volume change, which unmutes the TV

## 1.3.2

- Reconnect when the TV stops answering, instead of staying OK with out-of-date state
- Fix the setup link in the help, and explain which TV settings must be on

## 1.3.1

- Fix Set Mute State showing Muted while the TV is in standby, including when the module missed the TV turning off
- Fix a button pressed just before a poll occasionally showing the wrong power, volume or mute state
- Show the new power state as soon as the TV accepts a power command, so Mute Toggle works straight after Power On
- Re-read the TV state when it rejects a command, and log commands refused in standby at debug level instead of as errors

## 1.3.0

- Add presets for power, audio, HDMI inputs, picture mute and navigation
- Add Toggle to Set Mute State and Set Picture Mute State
- Read the TV's state on connect and after each command, with an optional Poll Interval, so variables and feedbacks are correct from the start
- Add `power_text`, `mute_text` and `picture_mute_text` variables
- Press Key and Set Input Source use readable ids; existing buttons are upgraded automatically
- Upgrade volume and input number values saved before 1.2.0
- Fix the module crashing when Target Port is empty, and malformed commands from fractional volume or input numbers
- Press Key now defaults to Home
- Document configuration, variables and presets in the help

## 1.2.0

- Updated to Companion API v2 (requires Companion 4.3 or later)
- Action and feedback option fields now support variables and expressions natively

## 1.1.0

- Add initial expression support

## 1.0.0

- Initial release with basic actions, feedbacks, and variables
- Supports power, volume, input source, and mute controls

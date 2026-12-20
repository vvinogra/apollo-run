## ADDED Requirements

### Requirement: iOS screenshot size
The iOS driver SHALL send every screenshot (an observation's, a stability poll's, a stream frame's) with a long edge of at most 1568 pixels: a capture within that limit as it is, a larger one scaled to a long edge of 1568 pixels, its other edge scaled by the same factor and rounded to the nearest pixel, drawn with high-quality interpolation. The same capture SHALL give the same bytes.

#### Scenario: iPhone 16
- **WHEN** an iOS simulator whose screen is 1179 x 2556 pixels (393 x 852 points) is observed
- **THEN** the screenshot is 723 x 1568 pixels

#### Scenario: Landscape
- **WHEN** the same device is observed in landscape
- **THEN** the screenshot is 1568 x 723 pixels

#### Scenario: Screen within the limit
- **WHEN** the screen is 750 x 1334 pixels
- **THEN** the screenshot is sent at 750 x 1334 pixels, encoded as before

#### Scenario: Stability poll
- **WHEN** `waitForStable` polls an iOS device whose screen does not change
- **THEN** each polled screenshot has the size the observation's screenshot has, and two in a row have the same bytes

### Requirement: Screen size is not the image size
A screenshot SHALL show the whole screen at a pixel size the driver chooses. The screen size reported with it SHALL stay in the units of taps and element bounds (points on iOS, pixels on Android), and no consumer SHALL take the image's pixel size for the screen size or a fixed multiple of it.

#### Scenario: Scaled screenshot
- **WHEN** the iOS driver sends a 723 x 1568 pixel screenshot of a 393 x 852 point screen
- **THEN** the reported screen size is 393 x 852, and element bounds and taps are in those points

#### Scenario: Point on a screenshot
- **WHEN** the grounder points at something on a screenshot
- **THEN** its answer is normalised per axis and converted with the reported screen size, so the tap lands on the same spot whatever the image's pixel size

### Requirement: Runner installed at every session
The host SHALL install its own iOS runner on a simulator every time a session starts, before launching it, so a session never uses a runner left by an earlier build.

#### Scenario: Simulator with an older runner
- **WHEN** a session starts on a simulator that has a runner from an earlier build
- **THEN** the host's runner is installed over it before it is launched, and the session's screenshots follow the current size rule

## 1. The limits of acquire_device

- [x] 1.1 `LocalDevicePool.acquire` takes a `startSignal` that bounds the driver's creation instead of the wait's signal
- [x] 1.2 `acquire_device` waits 180 s for a device and counts the driver's limit from when it holds one

## 2. Progress

- [x] 2.1 `acquire_device` sends progress notifications while it runs

## 3. The adb server on another computer

- [x] 3.1 `Driver.remoteAdbServer`, and the capture's warning in a run and a host session

## 4. Docs

- [x] 4.1 README, how-it-works, changeset

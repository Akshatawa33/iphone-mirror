# iPhone Mirror

Mirrors an iPhone's screen and sound to a Windows PC over the USB cable. It is a small AirPlay receiver that listens only on the network link the iPhone creates when Personal Hotspot runs over USB.

Tested with an iPhone 12 on Windows 11, at 1080p (H.264) and 1440p (H.265).

## What you need

- Windows 10 or 11
- [Node.js](https://nodejs.org), [FFmpeg](https://ffmpeg.org) on the PATH, and Google Chrome (Edge works for 1080p only)
- Apple's USB driver, which comes with the Apple Devices app from the Microsoft Store

```powershell
winget install OpenJS.NodeJS.LTS
winget install Gyan.FFmpeg
winget install Google.Chrome
```

## Build

The app compiles with the C# compiler built into Windows. In the project folder, run:

```powershell
powershell -ExecutionPolicy Bypass -File build.ps1
```

## Use

1. Connect the iPhone by cable, unlock it and tap **Trust**.
2. On the iPhone, turn on **Settings > Personal Hotspot > Allow Others to Join**.
3. Open `iPhone Mirror.exe` and wait for **Ready to mirror**. The first time, click **Allow through firewall**.
4. In Control Center, tap **Screen Mirroring** and choose **iPhone Mirror**.

Press F or double-click the picture for full screen.

While the hotspot is on, the PC may use the iPhone's mobile data. If it does, a **Save mobile data** button appears.

## Limits

- Protected video, such as Netflix, is expected to show a black picture.
- One iPhone at a time. No touch control from the PC.

## Test

`node engine/test.js` runs a simulated iPhone against the real server.

## Credits and licence

GPL-3.0, see [LICENSE](LICENSE). The protocol code is ported from [UxPlay](https://github.com/FDH2/UxPlay), and `engine/playfair.js` is translated from the `playfair` library in UxPlay and RPiPlay. The test handshake comes from [java-airplay-lib](https://github.com/serezhka/java-airplay-lib) (MIT, see [its licence](engine/LICENSE-java-airplay-lib.txt)).

Not affiliated with or endorsed by Apple.

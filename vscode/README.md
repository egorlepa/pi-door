# Pi Door for VS Code

Open a project folder and click **+** in the **Pi Door** sidebar to start a pi session. The extension runs your installed pi executable in RPC mode. If VS Code cannot find pi on its `PATH`, set `piDoor.piPath` to the absolute path of the executable.

Pi Door shows a desktop notification when a session finishes. Turn off `piDoor.completionNotifications` in VS Code Settings to disable it. Desktop notifications use `notify-send` on Linux and Windows interop in Remote WSL. On Linux, install `canberra-gtk-play` to play the completion sound when the notification daemon lacks sound support. If desktop delivery fails, Pi Door shows a notification inside VS Code and logs the error in its Output channel.

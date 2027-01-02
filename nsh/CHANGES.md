# Zoo NSH 0.1.1

Bug fixes for Zoo NSH.

- Keep the selected channel-list tab (All / Unread / Threads) when opening a channel on a narrow screen and after restarting.
- Retry suspended Electric Shape requests when the app returns from the background so loading finishes after resume.
- Load older messages in batches of 50 when scrolling up, using the existing `messages` Shape connection's subset snapshot.

# Zoo NSH 0.1.0

Initial release of Zoo NSH, a Native Shell client for Zoo.

- Linux desktop, Android (APK sideload), Web, and terminal (TUI) builds
- Channels, DMs, threads, search, notifications, E2EE, voice calls and SIP, admin settings, apps, and Zeee notes
- Automatic updates through signed OTA packages and full app updates (Linux and Android); Web updates through the service worker

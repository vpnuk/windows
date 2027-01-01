# VPNUK for Windows — Changelog

## 1.4.1

### AmneziaWG (new)
- Added AmneziaWG as a connection type.
- Added a choice of UDP ports: 3478 (default), 3480, 19302 and 8801.
- A fresh configuration is created on connection and removed on disconnect.
- Split tunnelling bypass rules are available for AmneziaWG.
- Added an AmneziaWG step to setup, with the option to install the AmneziaWG engine.
- The app also offers to install the engine on first connection if it is missing.
- Uninstalling or updating VPNUK cleans up its AmneziaWG tunnels.

### VPNUK Shield (new)
- Added Ad Blocker, Anti-Tracker, Malware Protection and Phishing Protection.
- Available with OpenVPN, WireGuard and AmneziaWG.
- Added a status check showing whether filtering is working.

### Two-factor authentication (new)
- Added two-factor sign-in for User Accounts, using an authenticator app, email code or backup code.
- Your User Account password is no longer saved on this PC.

### Languages (new)
- Added Spanish, French, German, Italian, Portuguese, Polish, Dutch, Russian, Chinese, Arabic, Hindi, Japanese and Turkish.
- Added a language menu on the main screen. On first run, VPNUK offers to use your Windows language.

### Interface
- We have updated the user interface.

## 1.4.0

### IKEv2
- Fixed IKEv2 connections from within the app.
- Improved account and server switching.
- Retained the Windows VPN profile for reliable reconnection after disconnecting or restarting the app.
- Improved IKEv2 connection error reporting.

### Installer
- Added a version-by-version changelog.
- Added a changelog link to the final setup screen alongside the Run VPNUK option.

## 1.3.9

### Split tunnelling
- Added IP address and IPv4 subnet bypass rules for OpenVPN and WireGuard.
- Listed destinations bypass the VPN and kill switch.
- Added expandable Split Tunnelling settings.

### Profiles
- Added a Save Profile button.
- Improved profile saving, including when the app or Windows closes unexpectedly.
- Improved profile dropdown styling.

### WireGuard
- Added fresh configuration generation on connection and configuration cleanup on disconnect.
- Added pending server cleanup when the server cannot be reached.
- Added native WireGuard diagnostics to the connection log.
- Improved installation, updating and repair.
- Added quiet installation with a visible progress message.
- Added optional removal of WireGuard and its adapters when uninstalling VPNUK.

### ARM64
- Added ARM64 OpenVPN installation and scramble obfuscation support.

### Installation and updating
- Improved installer dependency handling and cleanup.
- Fixed removal of saved application data when selected during uninstall.
- Improved the update process from version 1.3.8.

For help, use the Live Help tab in VPNUK or visit https://www.vpnuk.net/.

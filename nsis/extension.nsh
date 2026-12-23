
; ─────────────────────────────────────────────────────────────────────────────────
; extension.nsh — VPNUK custom NSIS hooks
;
; electron-builder v22.x template uses !ifmacrodef to check for custom macros.
; Only !macro definitions matter (not !define) for those checks.
;
; Template macro call sites confirmed from installSection.nsh analysis:
;   installSection.nsh  L78: !ifmacrodef customInstall  → !insertmacro customInstall
;   installer.nsi       L39: !insertmacro customHeader  (unconditional — must be defined)
;   installer.nsi       L68: !insertmacro customInit    (unconditional — must be defined)
;
; NOTE: customCreateDesktopIcon is NOT in any EB v22.x template. Shortcuts are
; created by EB's own code.  We fix them in customInstall and on app first launch.
; ─────────────────────────────────────────────────────────────────────────────────

; ─── customInstall ──────────────────────────────────────────────────────────────
; Called after file extraction by installSection.nsh.
; Creates the scheduled task and fixes both shortcuts to target schtasks.exe
; (so the UAC shield does not appear on the desktop icon).
!macro customInstall
    ; Write probe so CI can confirm this macro ran
    FileOpen $R9 "$INSTDIR\customInstall_ran.txt" w
    FileWrite $R9 "customInstall executed"
    FileClose $R9

    ; PSModulePath update — skip in silent mode (PowerShell startup is slow there)
    ${IfNot} ${Silent}
        nsExec::ExecToStack `powershell -NonInteractive -NoProfile -Command "[Environment]::SetEnvironmentVariable('PSModulePath', [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine') + [IO.Path]::PathSeparator + '$INSTDIR\PSModules', 'Machine')"`
        Pop $0
        Pop $0
    ${EndIf}

    ; ─── Task Scheduler via PowerShell ──────────────────────────────────────────
    ; Register-ScheduledTask is used instead of schtasks.exe CLI because the CLI
    ; /RL HIGHEST + /SC ONDEMAND combination can fail depending on Windows edition
    ; and group policy.  PowerShell's cmdlet handles all privilege configuration
    ; internally and handles paths-with-spaces cleanly.
    ;
    ; The task runs VPNUK.exe on demand at the highest available privilege for any
    ; member of BUILTIN\Administrators.  The shortcut targets schtasks.exe /Run
    ; so Windows does not show the UAC shield on the desktop icon.
    FileOpen $R9 "$TEMP\vpnuk_task.ps1" w
    FileWrite $R9 "$$action    = New-ScheduledTaskAction -Execute '$INSTDIR\VPNUK.exe'$\r$\n"
    FileWrite $R9 "$$principal = New-ScheduledTaskPrincipal -UserId $\"$$env:USERDOMAIN\$$env:USERNAME$\" -LogonType Interactive -RunLevel Highest$\r$\n"
    FileWrite $R9 "$$settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries$\r$\n"
    FileWrite $R9 "Register-ScheduledTask -TaskName 'VPNUK' -Action $$action -Principal $$principal -Settings $$settings -Force | Out-Null$\r$\n"
    FileClose $R9
    nsExec::ExecToStack 'powershell -NonInteractive -NoProfile -ExecutionPolicy Bypass -File "$TEMP\vpnuk_task.ps1"'
    Pop $0  ; PS exit code (0 = success)
    Pop $0  ; discard stdout text
    Delete "$TEMP\vpnuk_task.ps1" 

    ; ─── Shortcuts → schtasks.exe ────────────────────────────────────────────────
    ; electron-builder creates shortcuts pointing to VPNUK.exe (which shows the UAC
    ; shield because VPNUK.exe has a requireAdministrator manifest).  We delete and
    ; recreate them here so they target schtasks.exe /Run /TN VPNUK instead.
    ; The app also self-heals these shortcuts on first launch (main.js) in case
    ; electron-builder's shortcut creation runs after this macro.
    SetShellVarContext all
    Delete "$DESKTOP\VPNUK.lnk"
    CreateShortCut "$DESKTOP\VPNUK.lnk" "$WINDIR\System32\schtasks.exe" '/Run /TN "VPNUK"' "$INSTDIR\VPNUK.exe" 0
    Delete "$SMPROGRAMS\VPNUK\VPNUK.lnk"
    CreateShortCut "$SMPROGRAMS\VPNUK\VPNUK.lnk" "$WINDIR\System32\schtasks.exe" '/Run /TN "VPNUK"' "$INSTDIR\VPNUK.exe" 0
!macroend

; ─── customWelcomePage ──────────────────────────────────────────────────────────
!include MUI2.nsh
!macro customWelcomePage
!insertMacro MUI_PAGE_WELCOME
!macroEnd

; Keep electron-builder's normal Run checkbox and scheduled-task launch link.
; A separate hyperlink opens the installed changelog without internet access.
!macro customFinishPage
    !ifndef HIDE_RUN_AFTER_FINISH
        Function StartApp
            ${If} ${isUpdated}
                StrCpy $1 "--updated"
            ${Else}
                StrCpy $1 ""
            ${EndIf}
            ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
        FunctionEnd
        !define MUI_FINISHPAGE_RUN
        !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
    !endif
    !define MUI_FINISHPAGE_LINK "View the VPNUK changelog"
    !define MUI_FINISHPAGE_LINK_LOCATION "$INSTDIR\CHANGELOG.html"
    !insertmacro MUI_PAGE_FINISH
!macroend

; ────────────────────────────────────────────────────────────────────────────────
; COMMON
; ────────────────────────────────────────────────────────────────────────────────
!include nsDialogs.nsh
!include WordFunc.nsh
!include x64.nsh

!macro ClearStack
    ${Do}
        Pop $0
        IfErrors send
    ${Loop}
send:
!macroend
!define ClearStack "!insertmacro ClearStack"

!macro uninstallOvpn
    ; old versions
    ReadRegStr $0 HKLM SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\OpenVPN UninstallString
    ${If} $0 != ""
        nsExec::ExecToStack "$0 /S"  uninstall
        Pop $0
        Pop $0 ; Ruin inetc::get call if no pops made here
        MessageBox MB_OK "Deleting OpenVPN"
        Sleep 5000 ; Exec doesn't wait old uninstaller for some reason.
                   ; May conflict with installer later.
    ${EndIf}
    ; new versions (2.5.x+)
    nsExec::ExecToStack `wmic product where "name like 'OpenVPN _._.%'" get LocalPackage /format:list` 
    Pop $0
    Pop $0 ; LocalPackage=C:\Windows\Installer\1fb7bb.msi // No Instance(s) Available
    ${WordFind} $0 "LocalPackage=" "E-1" $0
    ${WordFind} $0 ".msi" "E+1{*" $0
    StrLen $1 $0
    ${If} $1 > 1
        nsExec::ExecToStack "MsiExec.exe /x $0 /passive"
    ${EndIf}
!macroend
!define uninstallOvpn "!insertmacro uninstallOvpn"

!define VPNUK_NSIS_DIRECTORY "${__FILEDIR__}"
!ifdef BUILD_UNINSTALLER
    Var wgRemovalFlag
!endif

!macro customUnInit
    ; Silent removal and upgrades never implicitly opt into shared-software removal.
    StrCpy $wgRemovalFlag "0"
    ; Explicit administrative opt-in also lets CI exercise the packaged hook.
    ; An automatic update can never enable it, even if the flag is supplied.
    ${IfNot} ${isUpdated}
        ${If} ${Silent}
            ${GetParameters} $R0
            ClearErrors
            ${GetOptions} $R0 "/REMOVEWIREGUARD" $R1
            ${IfNot} ${Errors}
                ${If} $R1 == ""
                    StrCpy $wgRemovalFlag "1"
                ${EndIf}
            ${EndIf}
            ; An absent optional switch is normal, not an uninstall error.
            ClearErrors
        ${EndIf}
    ${EndIf}
!macroend

!macro runWireGuardCleanup MODE
    InitPluginsDir
    File /oname=$PLUGINSDIR\wireguard-uninstall.ps1 "${VPNUK_NSIS_DIRECTORY}\wireguard-uninstall.ps1"
    File /oname=$PLUGINSDIR\WireGuardDevices.cs "${VPNUK_NSIS_DIRECTORY}\WireGuardDevices.cs"
    ; Use native Windows PowerShell on 64-bit Windows, including emulated NSIS.
    StrCpy $R6 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    IfFileExists "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" 0 +2
    StrCpy $R6 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    nsExec::ExecToStack /TIMEOUT=240000 '"$R6" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\wireguard-uninstall.ps1" -Mode "${MODE}" -ConfigDirectory "$APPDATA\VPNUK" -LogDirectory "$LOCALAPPDATA\VPNUK-WireGuard-Recovery"'
    Pop $R7
    Pop $R8
    ${If} $R7 == 3010
        SetRebootFlag true
        MessageBox MB_OK|MB_ICONEXCLAMATION "WireGuard removal requires a Windows restart. Removal is not confirmed complete until you restart.$\r$\nLog: $LOCALAPPDATA\VPNUK-WireGuard-Recovery\wireguard-uninstall.log"
    ${ElseIf} $R7 != 0
        SetErrorLevel 1
        MessageBox MB_OK|MB_ICONSTOP "WireGuard cleanup could not be completed or verified. WireGuard removal is not complete.$\r$\nClose WireGuard and retry, or check:$\r$\n$LOCALAPPDATA\VPNUK-WireGuard-Recovery\wireguard-uninstall.log$\r$\nResult: $R7"
        Abort
    ${EndIf}
!macroend

!macro cleanupVpnukTunnels
    ; Native ServiceController/registry discovery, without WMI/CIM. Only the
    ; exact VPNUK config directory proves ownership in this mode.
    !insertmacro runWireGuardCleanup "OwnedTunnels"
!macroend

!macro cleanupVpnukAmneziaWGTunnels
    InitPluginsDir
    File /oname=$PLUGINSDIR\awg-uninstall.ps1 "${VPNUK_NSIS_DIRECTORY}\awg-uninstall.ps1"
    StrCpy $R6 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
    IfFileExists "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" 0 +2
    StrCpy $R6 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
    nsExec::ExecToStack /TIMEOUT=120000 '"$R6" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\awg-uninstall.ps1" -ConfigDirectory "$APPDATA\VPNUK" -LogDirectory "$LOCALAPPDATA\VPNUK-AmneziaWG-Recovery"'
    Pop $R7
    Pop $R8
    ${If} $R7 != 0
        SetErrorLevel 1
        MessageBox MB_OK|MB_ICONSTOP "AmneziaWG tunnel cleanup could not be completed. Check:$\r$\n$LOCALAPPDATA\VPNUK-AmneziaWG-Recovery\awg-uninstall.log$\r$\nResult: $R7"
        Abort
    ${EndIf}
!macroend

!macro logWireGuardUninstall MESSAGE
    ; Call with current-user shell context. Preserve scratch registers and
    ; record only uninstall stages/options, never credentials or config keys.
    Push $R4
    CreateDirectory "$LOCALAPPDATA\VPNUK-WireGuard-Recovery"
    ClearErrors
    FileOpen $R4 "$LOCALAPPDATA\VPNUK-WireGuard-Recovery\wireguard-uninstall.log" a
    ${IfNot} ${Errors}
        FileSeek $R4 0 END
        FileWrite $R4 "VPNUK uninstaller: ${MESSAGE}$\r$\n"
        FileClose $R4
    ${EndIf}
    Pop $R4
!macroend

; Runs for interactive uninstall AND silent upgrades, before EB removes files
; or --delete-app-data. Page callbacks are not lifecycle hooks.
!macro customRemoveFiles
    SetShellVarContext current
    ; Preserve only the identity even if Electron cannot launch. This directory
    ; intentionally survives "Clear application user data".
    IfFileExists "$APPDATA\VPNUK\device.json" 0 vpnuk_identity_saved
    CreateDirectory "$LOCALAPPDATA\VPNUK-WireGuard-Recovery"
    ClearErrors
    CopyFiles /SILENT "$APPDATA\VPNUK\device.json" "$LOCALAPPDATA\VPNUK-WireGuard-Recovery\device.json"
    IfErrors 0 vpnuk_identity_saved
    MessageBox MB_OK "Cannot preserve the WireGuard cleanup record. No application files were removed. Check disk permissions and try again."
    Abort
vpnuk_identity_saved:
    !insertmacro logWireGuardUninstall "WireGuard removal selection=$wgRemovalFlag"
    ; At this stage only the explicit SILENT command-line opt-in is available.
    ; Electron-builder places customUninstallPage AFTER UNPAGE_INSTFILES.
    ; Interactive choices run in un.OvpnPageLeave, just like OpenVPN.
    ${IfNot} ${isUpdated}
        ${If} $wgRemovalFlag == "1"
            !insertmacro logWireGuardUninstall "Starting selected full WireGuard removal"
            !insertmacro runWireGuardCleanup "RemoveWireGuard"
        ${Else}
            !insertmacro logWireGuardUninstall "WireGuard not selected; preserving shared installation"
            !insertmacro cleanupVpnukTunnels
        ${EndIf}
    ${Else}
        !insertmacro logWireGuardUninstall "Upgrade; preserving shared WireGuard"
        !insertmacro cleanupVpnukTunnels
    ${EndIf}
    !insertmacro cleanupVpnukAmneziaWGTunnels
    !insertmacro logWireGuardUninstall "Local cleanup returned; starting remote peer cleanup"
    ; No credentials on the command line. Failure/offline/timeout leaves the
    ; durable device-label record for authenticated cleanup after reinstall.
    nsExec::ExecToStack /TIMEOUT=90000 '"$INSTDIR\VPNUK.exe" --cleanup-wireguard'
    Pop $0
    Pop $1
    ${If} $0 != 0
        DetailPrint "WireGuard server cleanup pending; the device identity is retained for recovery after reinstall."
        !insertmacro logWireGuardUninstall "Remote cleanup pending (result $0); recovery identity retained"
    ${Else}
        !insertmacro logWireGuardUninstall "Remote cleanup completed"
    ${EndIf}
    Delete "$APPDATA\VPNUK\vpnuk-*.conf"
    Delete "$APPDATA\VPNUK\shared.conf"
    Delete "$APPDATA\VPNUK\dedicated.conf"
    Delete "$APPDATA\VPNUK\11dedicated.conf"
    ; Interactive user-data selection is on the later extras page.
    ; Never read that choice here, before its controls exist.
    SetShellVarContext all
    RMDir /r "$INSTDIR"
!macroend

!macro radioBtnClick
    Pop $hwnd
    nsDialogs::GetUserData $hwnd
!macroend
!define radioBtnClick "!insertmacro radioBtnClick"

; ────────────────────────────────────────────────────────────────────────────────
; INSTALL PAGES (OpenVPN + WireGuard + AmneziaWG)
; ────────────────────────────────────────────────────────────────────────────────
!macro customPageAfterChangeDir
    !pragma warning disable 6040 ; Disable 'LangString is not set in language table of language <lang>'
    LangString title 1033 "OpenVPN"
    LangString subtitle 1033 "OpenVPN installation"
    Page custom ovpnPageCreate ovpnPageLeave

    LangString wgTitle 1033 "WireGuard"
    LangString wgSubtitle 1033 "WireGuard installation"
    Page custom wgPageCreate wgPageLeave

    LangString awgTitle 1033 "AmneziaWG"
    LangString awgSubtitle 1033 "AmneziaWG installation"
    Page custom awgPageCreate awgPageLeave

    Var ovpnVersion
    Var ovpnPath
    Var installedOvpnVer
    Var ovpnInstallerUrl
    Var ovpnDialog
    Var hwnd
    Var radioValue
    Var height

    Var wgVersion
    Var wgPath
    Var installedWgVer
    Var wgDialog
    Var wgHwnd
    Var wgRadioValue
    Var wgHeight
    Var wgInstallStatus

    Var awgDialog
    Var awgHwnd
    Var awgRadioValue
    Var awgInstallStatus

    Function ovpnPageCreate
        ${If} ${Silent}
            Abort  ; skip page (and its internet download) in silent mode
        ${EndIf}
        StrCpy $height 12
        !insertmacro MUI_HEADER_TEXT $(title) $(subtitle)
        nsDialogs::Create 1018
        Pop $ovpnDialog
        ${If} $ovpnDialog == error
            Abort
        ${EndIf} 

        ReadRegStr $ovpnPath HKLM SOFTWARE\OpenVPN exe_path
        ; Some installations store a quoted exe_path. Normalize only the outer
        ; quotes; preserve spaces and the actual file path.
        StrCpy $0 $ovpnPath 1
        ${If} $0 == '$\"'
            StrCpy $0 $ovpnPath 1 -1
            ${If} $0 == '$\"'
                StrLen $1 $ovpnPath
                IntOp $1 $1 - 2
                StrCpy $ovpnPath $ovpnPath $1 1
            ${EndIf}
        ${EndIf}
        ${If} $ovpnPath != ""
            Call getOvpnVersion ; => $installedOvpnVer
        ${EndIf}
        Call getFromVerionsJson
        
        ${NSD_CreateLabel} 0u 0u 100% 12u "Select OpenVPN to use:"
        Pop $hwnd
        
        StrCmp $ovpnPath "" +2 0
        StrCmp $ovpnVersion $installedOvpnVer install_option_end 0
        ${NSD_CreateRadioButton} 12u "$height\u" 100% 12u "Install OpenVPN $ovpnVersion"
        pop $hwnd
        nsDialogs::SetUserData $hwnd "true"
        ${NSD_OnClick} $hwnd radioBtnClick
        IntOp $height $height + 12
        StrCpy $radioValue "true"
    install_option_end:

        StrCmp $ovpnPath "" use_option_end 0
        ${NSD_CreateRadioButton} 12u "$height\u" 100% 12u "Use installed OpenVPN $installedOvpnVer"
        pop $hwnd
        nsDialogs::SetUserData $hwnd "false"
        ${NSD_OnClick} $hwnd radioBtnClick
        StrCpy $radioValue "false"
    use_option_end:

        ${NSD_Check} $hwnd

        nsDialogs::Show
    FunctionEnd

    Function radioBtnClick
        ${radioBtnClick}
        Pop $radioValue
    FunctionEnd

    Function getOvpnVersion
        StrCpy $installedOvpnVer ""
        IfFileExists "$ovpnPath" 0 ovpn_version_missing
        nsExec::ExecToStack /TIMEOUT=10000 '"$ovpnPath" --version'
        Pop $R0 ; process exit status (or error/timeout)
        Pop $R1 ; captured output; do not overwrite the exit status
        ${If} $R0 == "0"
        ${AndIf} $R1 != ""
            ${WordFind2X} $R1 "OpenVPN " " " "+1" $1
            StrCpy $installedOvpnVer $1
        ${EndIf}
        ${If} $installedOvpnVer == ""
            DetailPrint "OpenVPN version command unavailable (status $R0); checking the existing file's version resource."
            ClearErrors
            GetDLLVersion "$ovpnPath" $R2 $R3
            ${IfNot} ${Errors}
                IntOp $R4 $R2 >> 16
                IntOp $R5 $R2 & 0xFFFF
                IntOp $R6 $R3 >> 16
                StrCpy $installedOvpnVer "$R4.$R5.$R6"
            ${Else}
                StrCpy $installedOvpnVer "version unavailable"
                DetailPrint "Keeping the existing OpenVPN option; its version could not be determined."
            ${EndIf}
        ${EndIf}
        Return
    ovpn_version_missing:
        DetailPrint "The registered OpenVPN executable is absent; ignoring the stale registry path."
        StrCpy $ovpnPath ""
    FunctionEnd

    Function getFromVerionsJson
        ${ClearStack}
        inetc::get /NOCANCEL /SILENT "https://www.serverlistvault.com/versions.json" "$TEMP\versions.json" /END
        Pop $0
        ${If} $0 == "OK"
            nsJSON::Set /file "$TEMP\versions.json"
            
            nsJSON::Get "openvpn" "version" /end
            Pop $ovpnVersion

            ; Detect the native OS even when this installer is emulated on ARM.
            ReadEnvStr $1 PROCESSOR_ARCHITEW6432
            ${If} $1 == ""
                ReadEnvStr $1 PROCESSOR_ARCHITECTURE
            ${EndIf}
            ${If} $1 == "ARM64"
                StrCpy $1 "arm64"
            ${ElseIf} ${RunningX64}
                StrCpy $1 "win64"
            ${Else}
                StrCpy $1 "win32"
            ${EndIf}

            nsJSON::Get "openvpn" "original" $1 /end
            Pop $ovpnInstallerUrl

            nsJSON::Get "windows" "wireguard" "version" /end
            Pop $wgVersion

        ${Else}
            MessageBox MB_OK "Error loading versions.json:$\n$0"
        ${EndIf}
    FunctionEnd

    Function ovpnPageLeave
        ${If} $radioValue == ""
            MessageBox MB_OK "Please specify your choice"
            Abort
        ${ElseIf} $radioValue == true
            GetDlgItem $0 $hWndParent 1 ; 'Next' button handle
            EnableWindow $0 0

            ${If} $ovpnPath != ""
                ${uninstallOvpn}
            ${EndIf}

            ${ClearStack}
            inetc::get $ovpnInstallerUrl "$TEMP\ovpnInstaller.msi" /nocancel
            Pop $1
            
            ${If} $1 == "OK"
                ReadEnvStr $0 PROCESSOR_ARCHITEW6432
                ${If} $0 == ""
                    ReadEnvStr $0 PROCESSOR_ARCHITECTURE
                ${EndIf}
                ${If} $0 == "ARM64"
                    ; Let the ARM MSI select its own native driver features.
                    nsExec::ExecToStack 'msiexec.exe /i "$TEMP\ovpnInstaller.msi" SELECT_ASSOCIATIONS=0 /passive /norestart'
                ${Else}
                    nsExec::ExecToStack 'msiexec.exe /i "$TEMP\ovpnInstaller.msi" \
                        ADDLOCAL=OpenVPN,OpenVPN.Service,Drivers,Drivers.TAPWindows6 \
                        SELECT_ASSOCIATIONS=0 /passive /norestart'
                ${EndIf}
                Pop $0
                
                ${If} $0 != 0
                ${AndIf} $0 != 3010
                    Pop $0
                    MessageBox MB_OK "Error installing openvpn:$\n$0"
                    Abort
                ${EndIf}
                ; Write versions.json so the app doesn't prompt to update on first run
                CreateDirectory "$APPDATA\VPNUK"
                FileOpen $0 "$APPDATA\VPNUK\versions.json" w
                FileWrite $0 '{"openvpn":{"version":"$ovpnVersion"}}'
                FileClose $0
            ${Else}
                MessageBox MB_OK "Error loading openvpn:$\n$1"
                Abort
            ${EndIf}

            GetDlgItem $0 $hWndParent 1 ; 'Next' button handle
            EnableWindow $0 1
        ${EndIf}
    FunctionEnd

    ; =================== WireGuard functions ===================

    Function wgPageCreate
        ${If} ${Silent}
            Abort  ; skip page in silent mode
        ${EndIf}
        StrCpy $wgHeight 12
        !insertmacro MUI_HEADER_TEXT $(wgTitle) $(wgSubtitle)
        nsDialogs::Create 1018
        Pop $wgDialog
        ${If} $wgDialog == error
            Abort
        ${EndIf}

        StrCpy $wgPath ""
        IfFileExists "$PROGRAMFILES\WireGuard\wireguard.exe" 0 wg_check64
        StrCpy $wgPath "$PROGRAMFILES\WireGuard\wireguard.exe"
        Goto wg_version_check
    wg_check64:
        IfFileExists "$PROGRAMFILES64\WireGuard\wireguard.exe" 0 wg_no_install
        StrCpy $wgPath "$PROGRAMFILES64\WireGuard\wireguard.exe"
    wg_version_check:
        ReadRegStr $installedWgVer HKLM "SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\WireGuard" "DisplayVersion"
        ${If} $installedWgVer == ""
            StrCpy $installedWgVer "unknown"
        ${EndIf}
    wg_no_install:

        ${NSD_CreateLabel} 0u 0u 100% 12u "Select WireGuard to use:"
        Pop $wgHwnd

        StrCmp $wgPath "" +2 0
        StrCmp $wgVersion $installedWgVer wg_install_end 0
        ${NSD_CreateRadioButton} 12u "$wgHeight\u" 100% 12u "Install WireGuard $wgVersion"
        Pop $wgHwnd
        nsDialogs::SetUserData $wgHwnd "true"
        ${NSD_OnClick} $wgHwnd wgRadioBtnClick
        IntOp $wgHeight $wgHeight + 12
        StrCpy $wgRadioValue "true"
    wg_install_end:

        StrCmp $wgPath "" wg_use_end 0
        ${NSD_CreateRadioButton} 12u "$wgHeight\u" 100% 12u "Use Existing WireGuard"
        Pop $wgHwnd
        nsDialogs::SetUserData $wgHwnd "false"
        ${NSD_OnClick} $wgHwnd wgRadioBtnClick
        ${NSD_Check} $wgHwnd
        StrCpy $wgRadioValue "false"
    wg_use_end:

        ${NSD_CreateLabel} 0u 60u 100% 36u ""
        Pop $wgInstallStatus
        nsDialogs::Show
    FunctionEnd

    Function wgRadioBtnClick
        Pop $wgHwnd
        nsDialogs::GetUserData $wgHwnd
        Pop $wgRadioValue
    FunctionEnd

    Function wgPageLeave
        ${If} $wgRadioValue == ""
            MessageBox MB_OK "Please specify your choice"
            Abort
        ${ElseIf} $wgRadioValue == true
            GetDlgItem $0 $hWndParent 1
            EnableWindow $0 0
            GetDlgItem $0 $hWndParent 3
            EnableWindow $0 0
            GetDlgItem $0 $hWndParent 2
            EnableWindow $0 0
            ${NSD_SetText} $wgInstallStatus "Installing WireGuard...$\r$\nPlease wait while setup downloads, verifies and installs WireGuard."
            !insertmacro MUI_HEADER_TEXT "WireGuard" "Installing WireGuard — please wait"
            System::Call 'user32::UpdateWindow(p $wgInstallStatus)'
            System::Call 'user32::UpdateWindow(p $hWndParent)'

            ; Official MSI, quiet and DO_NOT_LAUNCH. Never execute a stale
            ; bootstrap EXE or pre-uninstall shared software/configurations.
            InitPluginsDir
            File /oname=$PLUGINSDIR\wireguard-install.ps1 "${VPNUK_NSIS_DIRECTORY}\wireguard-install.ps1"
            File /oname=$PLUGINSDIR\wireguard-uninstall.ps1 "${VPNUK_NSIS_DIRECTORY}\wireguard-uninstall.ps1"
            File /oname=$PLUGINSDIR\WireGuardHash.cs "${VPNUK_NSIS_DIRECTORY}\WireGuardHash.cs"
            StrCpy $R6 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
            IfFileExists "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" 0 +2
            StrCpy $R6 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
            nsExec::ExecToStack /TIMEOUT=480000 '"$R6" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\wireguard-install.ps1"'
            Pop $0
            Pop $1
            ${NSD_SetText} $wgInstallStatus ""
            GetDlgItem $R6 $hWndParent 1
            EnableWindow $R6 1
            GetDlgItem $R6 $hWndParent 3
            EnableWindow $R6 1
            GetDlgItem $R6 $hWndParent 2
            EnableWindow $R6 1
            ${If} $0 == 3010
                SetRebootFlag true
                MessageBox MB_OK|MB_ICONEXCLAMATION "WireGuard installed. Restart Windows before connecting."
            ${ElseIf} $0 != 0
                MessageBox MB_OK "WireGuard installation did not complete (result $0):$\n$1"
                Abort
            ${EndIf}

            GetDlgItem $0 $hWndParent 1
            EnableWindow $0 1
        ${EndIf}
    FunctionEnd

    ; =================== AmneziaWG functions ===================

    Function awgPageCreate
        ${If} ${Silent}
            Abort  ; the app offers the install on first AmneziaWG connection
        ${EndIf}
        !insertmacro MUI_HEADER_TEXT $(awgTitle) $(awgSubtitle)
        nsDialogs::Create 1018
        Pop $awgDialog
        ${If} $awgDialog == error
            Abort
        ${EndIf}

        ; VPNUK supports exactly AmneziaWG 3.1.0 (same rule as the app).
        StrCpy $R9 "false"
        IfFileExists "$PROGRAMFILES64\AmneziaWG\awg.exe" 0 awg_detected
        ClearErrors
        GetDLLVersion "$PROGRAMFILES64\AmneziaWG\amneziawg.exe" $R2 $R3
        IfErrors awg_detected
        IntOp $R4 $R2 >> 16
        IntOp $R5 $R2 & 0xFFFF
        IntOp $R6 $R3 >> 16
        ${If} "$R4.$R5.$R6" == "3.1.0"
            StrCpy $R9 "true"
        ${EndIf}
    awg_detected:

        ${NSD_CreateLabel} 0u 0u 100% 12u "Select AmneziaWG to use:"
        Pop $awgHwnd

        ${If} $R9 == "true"
            ${NSD_CreateRadioButton} 12u 12u 100% 12u "Use Existing AmneziaWG 3.1.0"
            Pop $awgHwnd
            nsDialogs::SetUserData $awgHwnd "false"
            ${NSD_OnClick} $awgHwnd awgRadioBtnClick
            ${NSD_Check} $awgHwnd
            StrCpy $awgRadioValue "false"
        ${Else}
            ${NSD_CreateRadioButton} 12u 24u 100% 12u "Skip (VPNUK will offer it when you first connect)"
            Pop $awgHwnd
            nsDialogs::SetUserData $awgHwnd "false"
            ${NSD_OnClick} $awgHwnd awgRadioBtnClick

            ${NSD_CreateRadioButton} 12u 12u 100% 12u "Install AmneziaWG 3.1.0"
            Pop $awgHwnd
            nsDialogs::SetUserData $awgHwnd "true"
            ${NSD_OnClick} $awgHwnd awgRadioBtnClick
            ${NSD_Check} $awgHwnd
            StrCpy $awgRadioValue "true"
        ${EndIf}

        ${NSD_CreateLabel} 0u 60u 100% 36u ""
        Pop $awgInstallStatus
        nsDialogs::Show
    FunctionEnd

    Function awgRadioBtnClick
        Pop $awgHwnd
        nsDialogs::GetUserData $awgHwnd
        Pop $awgRadioValue
    FunctionEnd

    Function awgPageLeave
        ${If} $awgRadioValue != "true"
            Return
        ${EndIf}
        GetDlgItem $0 $hWndParent 1
        EnableWindow $0 0
        GetDlgItem $0 $hWndParent 3
        EnableWindow $0 0
        GetDlgItem $0 $hWndParent 2
        EnableWindow $0 0
        ${NSD_SetText} $awgInstallStatus "Installing AmneziaWG...$\r$\nPlease wait while setup downloads, verifies and installs AmneziaWG."
        !insertmacro MUI_HEADER_TEXT "AmneziaWG" "Installing AmneziaWG — please wait"
        System::Call 'user32::UpdateWindow(p $awgInstallStatus)'
        System::Call 'user32::UpdateWindow(p $hWndParent)'

        ; Same worker the app uses: pinned checksum, signature check, DO_NOT_LAUNCH.
        InitPluginsDir
        File /oname=$PLUGINSDIR\awg-install.ps1 "${VPNUK_NSIS_DIRECTORY}\awg-install.ps1"
        StrCpy $R6 "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe"
        IfFileExists "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe" 0 +2
        StrCpy $R6 "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
        nsExec::ExecToStack /TIMEOUT=480000 '"$R6" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\awg-install.ps1"'
        Pop $0
        Pop $1
        ${NSD_SetText} $awgInstallStatus ""
        GetDlgItem $R6 $hWndParent 1
        EnableWindow $R6 1
        GetDlgItem $R6 $hWndParent 3
        EnableWindow $R6 1
        GetDlgItem $R6 $hWndParent 2
        EnableWindow $R6 1
        ${If} $0 == 3010
            SetRebootFlag true
            MessageBox MB_OK|MB_ICONEXCLAMATION "AmneziaWG installed. Restart Windows before connecting."
        ${ElseIf} $0 != 0
            MessageBox MB_OK "AmneziaWG installation did not complete (result $0).$\nRetry, or choose Skip to continue setup.$\nLog: %LOCALAPPDATA%\VPNUK-AmneziaWG-Recovery\awg-install.log"
            Abort
        ${EndIf}
    FunctionEnd

    !pragma warning enable 6040 ; Enable back
!macroend

; ────────────────────────────────────────────────────────────────────────────────
; UNINSTALL
; ────────────────────────────────────────────────────────────────────────────────
!macro customUninstallPage

; un.PSModulePath — remove our PSModules dir from the machine-wide PSModulePath.
; Uses a temp .ps1 file to avoid NSIS mangling the PowerShell quoting on the
; command line (the old one-liner caused "Missing ')' in method call" errors).
Var psmDir

Function un.PSModulePath
    StrCpy $psmDir "$INSTDIR\PSModules"

    FileOpen $R9 "$TEMP\vpnuk_rm_psmod.ps1" w
    FileWrite $R9 "$$modPath = [Environment]::GetEnvironmentVariable('PSModulePath', 'Machine')$\r$\n"
    FileWrite $R9 "$$sep     = [IO.Path]::PathSeparator$\r$\n"
    FileWrite $R9 "$$remove  = '$psmDir'$\r$\n"
    FileWrite $R9 "$$newPath = ($$modPath -split [regex]::Escape($$sep) | Where-Object { $$_ -ne $$remove }) -join $$sep$\r$\n"
    FileWrite $R9 "[Environment]::SetEnvironmentVariable('PSModulePath', $$newPath, 'Machine')$\r$\n"
    FileClose $R9

    nsExec::ExecToStack 'powershell -NonInteractive -NoProfile -ExecutionPolicy Bypass -File "$TEMP\vpnuk_rm_psmod.ps1"'
    Pop $0
    ${If} $0 != 0
        Pop $0
        MessageBox MB_OK "Error setting PSModulePath:$\n$0"
    ${Else}
        Pop $0
    ${EndIf}
    Delete "$TEMP\vpnuk_rm_psmod.ps1"
FunctionEnd

; -------------- Extras ---------------
    !pragma warning disable 6040
    LangString title 1033 "Uninstallation extras"
    LangString subtitle 1033 "Choose additional options"
    UninstPage custom un.OvpnPageCreate un.OvpnPageLeave

    Var ovpnDialog
    Var hwnd
    Var ovpnFlag
    Var userDataFlag
    Var userDataYes
    Var userDataNo
    Var wgRemovalYes
    Var wgRemovalNo

    Function un.OvpnPageCreate
        ${If} ${isUpdated}
            Abort
        ${EndIf}
        ReadRegStr $0 HKLM SOFTWARE\OpenVPN exe_path

        ; Pre-initialise flags so validation in Leave never sees empty string
        StrCpy $ovpnFlag "false"
        StrCpy $userDataFlag "false"

        !insertmacro MUI_HEADER_TEXT $(title) $(subtitle)
        nsDialogs::Create 1018
        Pop $ovpnDialog
        ${If} $ovpnDialog == error
            Abort
        ${EndIf}

    ; -------------- OpenVPN --------------
        ${If} $0 != ""
            ${NSD_CreateLabel} 0u 0u 100% 12u "Uninstall OpenVPN"
            Pop $hwnd

            ${NSD_CreateRadioButton} 12u 12u 100% 12u "Yes"
            pop $hwnd
            nsDialogs::SetUserData $hwnd "true"
            ${NSD_OnClick} $hwnd un.ovpnRadioClick
            ${NSD_AddStyle} $hwnd ${WS_GROUP}

            ${NSD_CreateRadioButton} 12u 24u 100% 12u "No"
            pop $hwnd
            nsDialogs::SetUserData $hwnd "false"
            ${NSD_OnClick} $hwnd un.ovpnRadioClick

            ${NSD_Check} $hwnd
            StrCpy $ovpnFlag "false"
        ${EndIf}

    ; ------------- Optional shared WireGuard removal -------------
        ${NSD_CreateLabel} 0u 40u 100% 12u "Uninstall WireGuard"
        Pop $hwnd
        ${NSD_CreateRadioButton} 12u 52u 100% 12u "Yes"
        Pop $wgRemovalYes
        ${NSD_AddStyle} $wgRemovalYes ${WS_GROUP}
        ${NSD_OnClick} $wgRemovalYes un.wgRemovalClick
        ${NSD_CreateRadioButton} 12u 64u 100% 12u "No"
        Pop $wgRemovalNo
        ${NSD_OnClick} $wgRemovalNo un.wgRemovalClick
        ${If} $wgRemovalFlag == "1"
            ${NSD_Check} $wgRemovalYes
        ${Else}
            ${NSD_Check} $wgRemovalNo
        ${EndIf}

    ; ------------- User data -------------
        ${NSD_CreateLabel} 0u 84u 100% 12u "Clear application user data"
        Pop $hwnd

        ${NSD_CreateRadioButton} 12u 96u 100% 12u "Yes"
        Pop $userDataYes
        nsDialogs::SetUserData $userDataYes "true"
        ${NSD_OnClick} $userDataYes un.dataRadioClick
        ${NSD_AddStyle} $userDataYes ${WS_GROUP}

        ${NSD_CreateRadioButton} 12u 108u 100% 12u "No"
        Pop $userDataNo
        nsDialogs::SetUserData $userDataNo "false"
        ${NSD_OnClick} $userDataNo un.dataRadioClick

        ${NSD_Check} $userDataNo
        StrCpy $userDataFlag "false"

    ; -------------------------------------
        nsDialogs::Show
    FunctionEnd

    Function un.ovpnRadioClick
        ${radioBtnClick}
        Pop $ovpnFlag
    FunctionEnd

    Function un.dataRadioClick
        ${radioBtnClick}
        Pop $userDataFlag
    FunctionEnd

    Function un.wgRemovalClick
        Pop $R0
        ${NSD_GetState} $wgRemovalYes $wgRemovalFlag
    FunctionEnd

    Function un.OvpnPageLeave
        ${NSD_GetState} $wgRemovalYes $wgRemovalFlag
        ; Read the actual control, not an earlier lifecycle flag or click event.
        ${NSD_GetState} $userDataYes $R0
        StrCpy $userDataFlag "false"
        ${If} $R0 == ${BST_CHECKED}
            StrCpy $userDataFlag "true"
        ${EndIf}
        ${If} $ovpnFlag == ""
        ${OrIf} $userDataFlag == ""
            MessageBox MB_OK "Please specify your choice"
            Abort
        ${EndIf}
        
        GetDlgItem $0 $hWndParent 1 ; 'Next' button handle
        EnableWindow $0 0

        SetShellVarContext current

        ; The extras page follows VPNUK's main removal step in electron-builder.
        ; Run the interactive choice HERE, when the checkbox has been read.
        ; Helpers are embedded in the still-running temporary uninstaller;
        ; they do not depend on files left in $INSTDIR.
        !insertmacro logWireGuardUninstall "Interactive WireGuard removal selection=$wgRemovalFlag"
        ${IfNot} ${isUpdated}
            ${If} $wgRemovalFlag == "1"
                !insertmacro logWireGuardUninstall "Starting selected interactive full WireGuard removal"
                !insertmacro runWireGuardCleanup "RemoveWireGuard"
            ${EndIf}
        ${EndIf}

        ; This page follows customRemoveFiles. Remote peer cleanup and the
        ; credential-free recovery identity have already been handled there.
        ; Remove profiles, credentials, preferences and Electron session data
        ; only after the user has explicitly selected Yes.
        !insertmacro logWireGuardUninstall "Interactive clear application user data=$userDataFlag"
        ${If} $userDataFlag == "true"
            ClearErrors
            RMDir /r "$APPDATA\VPNUK"
            IfErrors vpnuk_user_data_failed
            IfFileExists "$APPDATA\VPNUK\*.*" vpnuk_user_data_failed vpnuk_user_data_cleared
        vpnuk_user_data_failed:
            !insertmacro logWireGuardUninstall "Application user data removal NOT COMPLETE"
            MessageBox MB_OK|MB_ICONSTOP "Application user data could not be fully removed.$\r$\nClose VPNUK and retry.$\r$\nFolder: $APPDATA\VPNUK"
            GetDlgItem $0 $hWndParent 1
            EnableWindow $0 1
            Abort
        vpnuk_user_data_cleared:
            !insertmacro logWireGuardUninstall "Application user data removed"
        ${EndIf}

        ; ----------- Updater cache -----------
        RMDir /r "$LOCALAPPDATA\vpnuk-updater"

        ; -------------- OpenVPN --------------
        ${If} $ovpnFlag == true
            ${uninstallOvpn}
        ${EndIf}

        ; Owned-tunnel/key/server cleanup runs in customRemoveFiles.
        ; Interactive shared-software choices belong on this extras page.
        
        SetShellVarContext all

        ; ─── Task Scheduler cleanup ─────────────────────────────────────
        nsExec::ExecToStack 'schtasks /Delete /TN "VPNUK" /F'
        Pop $0
        Pop $0
        nsExec::ExecToStack 'schtasks /Delete /TN "VPNUK-Startup" /F'
        Pop $0
        Pop $0

        ; ─── PSModulePath cleanup ───────────────────────────────────────────
        call un.PSModulePath

        GetDlgItem $0 $hWndParent 1 ; 'Next' button handle
        EnableWindow $0 1
    FunctionEnd
    !pragma warning enable 6040
!macroend

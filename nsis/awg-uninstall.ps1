param(
    [string]$ConfigDirectory = (Join-Path $env:APPDATA 'VPNUK'),
    [string]$LogDirectory = (Join-Path $env:LOCALAPPDATA 'VPNUK-AmneziaWG-Recovery')
)
$ErrorActionPreference = 'Stop'

function Write-AwgCleanupLog([string]$Message) {
    if (-not $script:CleanupLog) { return }
    try { Add-Content -LiteralPath $script:CleanupLog -Value $Message -Encoding UTF8 } catch {}
}

function Invoke-AwgOwnedTunnelCleanup {
    New-Item -ItemType Directory -Path $LogDirectory -Force | Out-Null
    $script:CleanupLog = Join-Path $LogDirectory 'awg-uninstall.log'
    Write-AwgCleanupLog 'Beginning VPNUK AmneziaWG owned-tunnel cleanup.'

    $services = @(Get-Service -Name 'AmneziaWGTunnel$vpnuk-awg-*' -ErrorAction SilentlyContinue)
    foreach ($svc in $services) {
        $svcName = $svc.Name
        if ($svcName -notmatch '^AmneziaWGTunnel\$vpnuk-awg-[a-f0-9]{22}$') { continue }
        $regPath = "HKLM:\SYSTEM\CurrentControlSet\Services\$svcName"
        $imagePath = (Get-ItemProperty -Path $regPath -Name ImagePath -ErrorAction SilentlyContinue).ImagePath
        if (-not $imagePath -or $imagePath -notmatch 'amneziawg\.exe' -or $imagePath -notmatch '/tunnelservice') {
            Write-AwgCleanupLog "Skipping unverified service $svcName."
            continue
        }
        $normalizedConfigDir = $ConfigDirectory.TrimEnd('\').ToLowerInvariant()
        if ($imagePath.ToLowerInvariant().IndexOf($normalizedConfigDir) -lt 0) {
            Write-AwgCleanupLog "Skipping non-VPNUK service $svcName."
            continue
        }
        Write-AwgCleanupLog "Stopping owned AmneziaWG service $svcName."
        & sc.exe stop $svcName | Out-Null
        $deadline = (Get-Date).AddSeconds(20)
        while ((Get-Date) -lt $deadline) {
            $current = Get-Service -Name $svcName -ErrorAction SilentlyContinue
            if (-not $current -or $current.Status -eq 'Stopped') { break }
            Start-Sleep -Milliseconds 300
        }
        $afterStop = Get-Service -Name $svcName -ErrorAction SilentlyContinue
        if ($afterStop -and $afterStop.Status -ne 'Stopped') {
            throw "Owned AmneziaWG service $svcName did not stop in time."
        }
        Write-AwgCleanupLog "Deleting owned AmneziaWG service $svcName."
        & sc.exe delete $svcName | Out-Null
    }

    if (Test-Path -LiteralPath $ConfigDirectory -PathType Container) {
        Get-ChildItem -LiteralPath $ConfigDirectory -Filter 'vpnuk-awg-*.conf.dpapi' -ErrorAction SilentlyContinue |
            ForEach-Object { Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue }
    }

    Write-AwgCleanupLog 'VPNUK AmneziaWG owned-tunnel cleanup completed.'
    return 0
}

try { exit (Invoke-AwgOwnedTunnelCleanup) }
catch {
    Write-AwgCleanupLog ('AWG CLEANUP FAILED: ' + $_.Exception.Message)
    exit 1
}

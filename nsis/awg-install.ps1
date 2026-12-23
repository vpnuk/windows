param([string]$LogDirectory = (Join-Path $env:LOCALAPPDATA 'VPNUK-AmneziaWG-Recovery'))
$ErrorActionPreference = 'Stop'

function Write-InstallLog([string]$Message) {
    if (-not $script:InstallLog) { return }
    try { Add-Content -LiteralPath $script:InstallLog -Value $Message -Encoding UTF8 } catch {}
}

function Invoke-Native([string]$File, [string[]]$Arguments, [int]$TimeoutSeconds) {
    $process = Start-Process -FilePath $File -ArgumentList $Arguments -WindowStyle Hidden -PassThru
    if (-not $process.WaitForExit($TimeoutSeconds * 1000)) {
        try { $process.Kill() } catch {}
        throw 'Installer timed out.'
    }
    return $process.ExitCode
}

function Get-AwgReleaseEntry([string]$Architecture) {
    $entries = @{
        AMD64 = @{
            Name = 'amneziawg-amd64-3.1.0.msi'
            Hash = 'a1b48ea8699cd347832a3691d832004574ef8ad65bcf887611ac8acb99b7de8b'
        }
        ARM64 = @{
            Name = 'amneziawg-arm64-3.1.0.msi'
            Hash = '3aec023884944890fac151f9cd4be3e92d39f9987c49da248837529c006ea2aa'
        }
        X86 = @{
            Name = 'amneziawg-x86-3.1.0.msi'
            Hash = '30861d9f8feaf3a643777b8da3189a275b130bfa6d109708f81c6cd730973347'
        }
    }
    $key = $Architecture.ToUpperInvariant()
    if (-not $entries.ContainsKey($key)) { throw "Unsupported Windows architecture: $Architecture" }
    return $entries[$key]
}

# versions.json supplies the download location (windows.amneziawg.<key>).
# The package must still match the pinned checksum above and be signed.
function Get-AwgDownloadUri([string]$Architecture, [string]$Name) {
    $key = @{ AMD64 = 'win64'; ARM64 = 'arm64'; X86 = 'win32' }[$Architecture.ToUpperInvariant()]
    $link = $null
    try {
        $response = Invoke-WebRequest -UseBasicParsing -Uri 'https://www.serverlistvault.com/versions.json' -TimeoutSec 15
        $link = ($response.Content.TrimStart([char]0xFEFF) | ConvertFrom-Json).windows.amneziawg.$key
    } catch {
        Write-InstallLog 'versions.json could not be read.'
    }
    if (-not $link) {
        Write-InstallLog 'Using the built-in official AmneziaWG download location.'
        return 'https://github.com/amnezia-vpn/amneziawg-windows-client/releases/download/3.1.0/' + $Name
    }
    if ($link -notmatch '^https://') { throw 'The AmneziaWG link in versions.json must use https.' }
    Write-InstallLog 'Using the AmneziaWG download location from versions.json.'
    return [string]$link
}

function Assert-OfficialMsi([string]$File, [string]$ExpectedHash) {
    $actual = (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actual -ne $ExpectedHash) { throw 'Official AmneziaWG package checksum verification failed.' }
    $signature = Get-AuthenticodeSignature -LiteralPath $File
    if ($signature.Status -ne 'Valid' -or -not $signature.SignerCertificate) {
        throw 'Official AmneziaWG package signature verification failed.'
    }
}

function Invoke-Install {
    New-Item -ItemType Directory -Path $LogDirectory -Force | Out-Null
    $script:InstallLog = Join-Path $LogDirectory 'awg-install.log'
    $temporary = Join-Path ([IO.Path]::GetTempPath()) ('vpnuk-awg-' + [guid]::NewGuid())
    New-Item -ItemType Directory -Path $temporary | Out-Null
    try {
        $architecture = $env:PROCESSOR_ARCHITEW6432
        if (-not $architecture) { $architecture = $env:PROCESSOR_ARCHITECTURE }
        $entry = Get-AwgReleaseEntry $architecture
        $file = Join-Path $temporary $entry.Name
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        $uri = Get-AwgDownloadUri $architecture $entry.Name
        Write-InstallLog "Downloading pinned AmneziaWG $($entry.Name)."
        Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile $file -TimeoutSec 180
        Assert-OfficialMsi $file $entry.Hash
        $msiLog = Join-Path $LogDirectory 'awg-install-msi.log'
        $arguments = @('/i', $file, '/qn', '/norestart', 'DO_NOT_LAUNCH=1', '/L*v', $msiLog)
        $code = Invoke-Native "$env:SystemRoot\System32\msiexec.exe" $arguments 300
        if ($code -notin @(0, 3010)) { throw "Windows Installer returned code $code." }

        $root = $env:ProgramW6432
        if (-not $root) { $root = $env:ProgramFiles }
        $exe = Join-Path $root 'AmneziaWG\amneziawg.exe'
        $cli = Join-Path $root 'AmneziaWG\awg.exe'
        foreach ($binary in @($exe, $cli)) {
            if (-not (Test-Path -LiteralPath $binary -PathType Leaf)) {
                throw 'AmneziaWG installation did not place the expected tunnel engine files.'
            }
            $binarySignature = Get-AuthenticodeSignature -LiteralPath $binary
            if ($binarySignature.Status -ne 'Valid' -or -not $binarySignature.SignerCertificate) {
                throw 'Installed AmneziaWG engine signature verification failed.'
            }
        }
        $version = [Diagnostics.FileVersionInfo]::GetVersionInfo($exe).FileVersion
        if ($version -notmatch '^3\.1\.0(?:\.|$)') { throw 'Installed AmneziaWG engine version did not match the supported release.' }
        Write-InstallLog 'AmneziaWG 3.1.0 installed and signature-checked. Standalone UI was not launched.'
        return $code
    } finally {
        if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Recurse -Force }
    }
}

try { exit (Invoke-Install) }
catch {
    Write-InstallLog ('INSTALL FAILED: ' + $_.Exception.Message)
    exit 1
}

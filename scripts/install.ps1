[CmdletBinding()]
param(
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"

function Invoke-NativeCommand {
  param(
    [Parameter(Mandatory = $true)]
    [string]$FilePath,
    [string[]]$Arguments = @()
  )

  $previousPreference = $ErrorActionPreference
  $ErrorActionPreference = "Continue"
  try {
    $rawOutput = & $FilePath @Arguments 2>&1
    $exitCode = $LASTEXITCODE
    $outputText = ($rawOutput | ForEach-Object { $_.ToString() }) -join "`n"
    return [PSCustomObject]@{
      ExitCode = $exitCode
      Output   = $outputText
    }
  } finally {
    $ErrorActionPreference = $previousPreference
  }
}

function Test-DockerAvailable {
  if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
    throw "Docker is not installed. Please install Docker Desktop for Windows first."
  }

  $composeVer = Invoke-NativeCommand -FilePath "docker" -Arguments @("compose", "version")
  if ($composeVer.ExitCode -ne 0) {
    throw "Docker Compose v2 ('docker compose') is required."
  }

  $dockerOs = Invoke-NativeCommand -FilePath "docker" -Arguments @("info", "--format", "{{.OSType}}")
  if ($dockerOs.ExitCode -ne 0) {
    throw "Docker daemon is not running. Please start Docker Desktop for Windows and retry."
  }
  if ($dockerOs.Output.Trim().ToLowerInvariant() -eq "windows") {
    throw "Docker Desktop is currently set to Windows containers mode. Please switch Docker Desktop to Linux containers and retry."
  }
}

function Assert-ComposeFile {
  $composePath = Join-Path (Get-Location) "docker-compose.yml"
  if (-not (Test-Path $composePath)) {
    throw "docker-compose.yml not found in $(Get-Location). Please download docker-compose.yml into this directory and re-run."
  }
}

function Get-GpuProfile {
  $nvidiaSmiPath = $null
  $nvidiaSmiCmd = Get-Command nvidia-smi -ErrorAction SilentlyContinue
  if ($null -ne $nvidiaSmiCmd) {
    $nvidiaSmiPath = $nvidiaSmiCmd.Source
  } elseif (-not [string]::IsNullOrEmpty($env:ProgramFiles)) {
    $fallbackPath = Join-Path $env:ProgramFiles "NVIDIA Corporation\NVSMI\nvidia-smi.exe"
    if (Test-Path $fallbackPath) {
      $nvidiaSmiPath = $fallbackPath
    }
  }

  if ($null -ne $nvidiaSmiPath) {
    $smiResult = Invoke-NativeCommand -FilePath $nvidiaSmiPath -Arguments @("-L")
    if ($smiResult.ExitCode -eq 0 -and ($smiResult.Output -match '(?m)^GPU \d+:')) {
      $runtimesResult = Invoke-NativeCommand -FilePath "docker" -Arguments @("info", "--format", "{{json .Runtimes}}")
      if ($runtimesResult.ExitCode -eq 0 -and ($runtimesResult.Output -match "nvidia")) {
        return "nvidia"
      }
      $osTypeResult = Invoke-NativeCommand -FilePath "docker" -Arguments @("info", "--format", "{{.OSType}}")
      $kernelResult = Invoke-NativeCommand -FilePath "docker" -Arguments @("info", "--format", "{{.KernelVersion}}")
      if ($osTypeResult.ExitCode -eq 0 -and $osTypeResult.Output.Trim().ToLowerInvariant() -eq "linux" -and
          $kernelResult.ExitCode -eq 0 -and ($kernelResult.Output -match "WSL2|microsoft")) {
        return "nvidia"
      }
      Write-Warning "NVIDIA GPU detected, but Docker NVIDIA support was not confirmed; falling back to 'cpu' profile."
    }
  }
  return "cpu"
}

function ConvertTo-SignalingUrl {
  param([string]$RawUrl)
  if ([string]::IsNullOrWhiteSpace($RawUrl)) {
    return ""
  }
  $trimmed = $RawUrl.Trim()
  if ($trimmed -match '[\s\x00-\x1F\x7F]') {
    throw "Invalid WebRTC Signaling URL format."
  }
  $parsed = $null
  if (-not [System.Uri]::TryCreate($trimmed, [System.UriKind]::Absolute, [ref]$parsed)) {
    throw "Invalid WebRTC Signaling URL format."
  }
  switch ($parsed.Scheme.ToLowerInvariant()) {
    "https" { return "wss://$($parsed.Authority)/_relay/connect" }
    "http" { return "ws://$($parsed.Authority)/_relay/connect" }
    "wss" {
      if ($parsed.AbsolutePath -eq "/" -or [string]::IsNullOrEmpty($parsed.AbsolutePath)) {
        return "wss://$($parsed.Authority)/_relay/connect"
      }
      return "wss://$($parsed.Authority)$($parsed.PathAndQuery)"
    }
    "ws" {
      if ($parsed.AbsolutePath -eq "/" -or [string]::IsNullOrEmpty($parsed.AbsolutePath)) {
        return "ws://$($parsed.Authority)/_relay/connect"
      }
      return "ws://$($parsed.Authority)$($parsed.PathAndQuery)"
    }
    default {
      throw "Invalid WebRTC Signaling URL scheme: $($parsed.Scheme)"
    }
  }
}

function Read-SecretInput {
  param([Parameter(Mandatory = $true)][string]$Prompt)
  $secure = Read-Host $Prompt -AsSecureString
  try {
    if ($null -eq $secure -or $secure.Length -eq 0) {
      return ""
    }
    $bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try {
      return [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    } finally {
      [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
  } finally {
    if ($null -ne $secure) {
      $secure.Dispose()
    }
  }
}

function Format-EnvValue {
  param([AllowEmptyString()][string]$Value)
  if ([string]::IsNullOrEmpty($Value)) {
    return ""
  }
  if ($Value -match '[\r\n]') {
    throw "Environment values must not contain newlines."
  }
  if (-not $Value.Contains('$') -and $Value -notmatch '^[''"]') {
    return $Value
  }
  if (-not $Value.Contains("'")) {
    return "'$Value'"
  }
  $escaped = $Value.Replace('\', '\\').Replace('"', '\"').Replace('$', '\$')
  return "`"$escaped`""
}

function Protect-EnvFileAcl {
  param([Parameter(Mandatory = $true)][string]$Path)
  if ($env:OS -ne "Windows_NT") {
    return
  }
  try {
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    $currentUserSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
    $sids = @(
      $currentUserSid
      (New-Object System.Security.Principal.SecurityIdentifier("S-1-5-18"))
      (New-Object System.Security.Principal.SecurityIdentifier("S-1-5-32-544"))
    )
    foreach ($sid in $sids) {
      if ($null -eq $sid) {
        continue
      }
      $rule = New-Object System.Security.AccessControl.FileSystemAccessRule(
        $sid,
        [System.Security.AccessControl.FileSystemRights]::FullControl,
        [System.Security.AccessControl.AccessControlType]::Allow
      )
      $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $Path -AclObject $acl
  } catch {
    Write-Warning "Failed to restrict ACL on ${Path}: $($_.Exception.Message)"
  }
}

function ConvertTo-TurnApiUrl {
  param([string]$RawInput)
  if ([string]::IsNullOrWhiteSpace($RawInput)) {
    return ""
  }
  $trimmed = $RawInput.Trim()
  if ($trimmed -match '[\s\x00-\x1F\x7F]') {
    throw "Invalid TURN Key ID or HTTPS TURN API URL format."
  }
  if ($trimmed -match '://') {
    $parsed = $null
    if (-not [System.Uri]::TryCreate($trimmed, [System.UriKind]::Absolute, [ref]$parsed)) {
      throw "Invalid TURN API URL format."
    }
    if ($parsed.Scheme.ToLowerInvariant() -ne "https") {
      throw "TURN API URL must use https:// scheme."
    }
    return $parsed.AbsoluteUri
  }
  if ($trimmed -match '[/\\?#]') {
    throw "Invalid TURN Key ID format."
  }
  return "https://rtc.live.cloudflare.com/v1/turn/keys/$([System.Uri]::EscapeDataString($trimmed))/credentials/generate-ice-servers"
}

Test-DockerAvailable
if (-not $DryRun) {
  Assert-ComposeFile
}

$envPath = Join-Path (Get-Location) ".env"
if (Test-Path $envPath) {
  Write-Warning "Existing .env found in $(Get-Location)."
  $overwrite = Read-Host "Overwrite existing .env? [y/N]"
  if ($overwrite -notmatch '^[Yy]$') {
    Write-Host "Installation cancelled."
    exit 1
  }
}

$gpuProfile = Get-GpuProfile
Write-Host "Detected GPU profile: $gpuProfile"

$inputPort = Read-Host "Host port [9001]"
$tesroidPort = if ([string]::IsNullOrWhiteSpace($inputPort)) { "9001" } else { $inputPort.Trim() }
[int]$parsedPort = 0
if (-not [int]::TryParse($tesroidPort, [ref]$parsedPort) -or $parsedPort -lt 1 -or $parsedPort -gt 65535) {
  throw "Invalid host port: $tesroidPort"
}

$inputTz = Read-Host "Timezone [Asia/Tokyo]"
$tz = if ([string]::IsNullOrWhiteSpace($inputTz)) { "Asia/Tokyo" } else { $inputTz.Trim() }

$inputLocale = Read-Host "Browser locale [ja-JP]"
$locale = if ([string]::IsNullOrWhiteSpace($inputLocale)) { "ja-JP" } else { $inputLocale.Trim() }

$inputSignalUrl = Read-Host "WebRTC Signaling URL (wss://.../_relay/connect or https://...workers.dev, press Enter for local/WS mode)"
$transportMode = "ws"
$webrtcSignalingUrl = ""
$webrtcRelayToken = ""
$webrtcIceServers = ""
$webrtcTurnApiUrl = ""
$webrtcTurnApiToken = ""
$webrtcTurnTtlSeconds = "3600"

try {
  if (-not [string]::IsNullOrWhiteSpace($inputSignalUrl)) {
    $webrtcSignalingUrl = ConvertTo-SignalingUrl -RawUrl $inputSignalUrl
    $webrtcRelayToken = (Read-SecretInput -Prompt "WEBRTC_RELAY_TOKEN (from deploy/relay-worker/setup.mjs)").Trim()
    if ($webrtcRelayToken.Length -lt 16 -or $webrtcRelayToken -match '[\s\x00-\x1F\x7F]') {
      throw "Invalid WEBRTC_RELAY_TOKEN (minimum 16 characters, no whitespace)."
    }
    $transportMode = "webrtc"
    $webrtcIceServers = '[{"urls":"stun:stun.l.google.com:19302"}]'

    Write-Host "Note: TURN relay is required for Tesla in-car browsers (device auth ON is also required)."
    $inputTurnKey = Read-Host "Cloudflare Realtime TURN Key ID or https:// TURN API URL (press Enter to configure later in .env)"
    if (-not [string]::IsNullOrWhiteSpace($inputTurnKey)) {
      $webrtcTurnApiUrl = ConvertTo-TurnApiUrl -RawInput $inputTurnKey
      $webrtcTurnApiToken = (Read-SecretInput -Prompt "WEBRTC_TURN_API_TOKEN (Cloudflare Realtime TURN API Token)").Trim()
      if ([string]::IsNullOrWhiteSpace($webrtcTurnApiToken) -or $webrtcTurnApiToken -match '[\s\x00-\x1F\x7F]') {
        throw "Invalid WEBRTC_TURN_API_TOKEN (must be non-empty without whitespace)."
      }
    }
  }

  $envLines = @(
    "COMPOSE_PROFILES=$gpuProfile"
    "TESROID_PORT=$tesroidPort"
    "PORT=8080"
    "DATA_DIR=/data"
    "DISPLAY=:99"
    "LOCALE=$locale"
    "TZ=$tz"
    "ENCODER_MODE=auto"
    "VAAPI_DEVICE="
    "LIBVA_DRIVER_NAME="
    "TELEMETRY_LOG_DIR="
    "TESROID_LOG_DIR="
    "TRUST_PROXY=false"
    "TRANSPORT_MODE=$transportMode"
    "WEBRTC_SIGNALING_URL=$(Format-EnvValue $webrtcSignalingUrl)"
    "WEBRTC_RELAY_TOKEN=$(Format-EnvValue $webrtcRelayToken)"
    "WEBRTC_ICE_SERVERS=$(Format-EnvValue $webrtcIceServers)"
    "WEBRTC_TURN_API_URL=$(Format-EnvValue $webrtcTurnApiUrl)"
    "WEBRTC_TURN_API_TOKEN=$(Format-EnvValue $webrtcTurnApiToken)"
    "WEBRTC_TURN_TTL_SECONDS=$webrtcTurnTtlSeconds"
    "BUFFER_HOLD_EXPIRE_MINUTES=10"
    "ALLOW_FILE_URL=false"
    "TUNNEL_TOKEN="
  )

  $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
  $envContent = ($envLines -join "`n") + "`n"
  $tmpEnvPath = Join-Path (Get-Location) ".env.tmp.$([System.Guid]::NewGuid().ToString('N'))"
  try {
    [System.IO.File]::WriteAllText($tmpEnvPath, "", $utf8NoBom)
    Protect-EnvFileAcl -Path $tmpEnvPath
    [System.IO.File]::WriteAllText($tmpEnvPath, $envContent, $utf8NoBom)
    Move-Item -LiteralPath $tmpEnvPath -Destination $envPath -Force
  } catch {
    if (Test-Path -LiteralPath $tmpEnvPath) {
      Remove-Item -LiteralPath $tmpEnvPath -Force -ErrorAction SilentlyContinue
    }
    throw
  }
} finally {
  $webrtcRelayToken = $null
  $webrtcTurnApiToken = $null
}

if ($DryRun) {
  Write-Host "Dry run complete: generated .env with COMPOSE_PROFILES=$gpuProfile."
  exit 0
}

docker compose pull
if ($LASTEXITCODE -ne 0) { throw "docker compose pull failed." }

docker compose up -d --remove-orphans
if ($LASTEXITCODE -ne 0) { throw "docker compose up failed." }

Write-Host "Tesroid started (profile=$gpuProfile). Health check: http://127.0.0.1:$tesroidPort/api/health"

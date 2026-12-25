# Set up Google sign-in for the calendar widget, from this laptop (run from the pidisplay folder).
#   .\deploy\calendar-google.ps1 -ClientId 1234-abc.apps.googleusercontent.com
#                                       save the Google OAuth client on the Pi (asks for the client secret)
#   .\deploy\calendar-google.ps1        list the signed-in Google accounts
#   .\deploy\calendar-google.ps1 -Add   sign in one more Gmail account in this laptop's browser (through an SSH
#                                       tunnel). You can also sign in on the display: person icon on the calendar.
# The secret and every account's tokens stay on the Pi in ~/pidisplay-data/google-calendar.json (readable by dan
# only), never in git and never sent to the browser. Setup steps: docs/CALENDAR.md.
param([string]$ClientId, [string]$ClientSecret, [switch]$Add, [string]$PiHost = 'dan@piboy')
$ErrorActionPreference = 'Stop'
$OutputEncoding = New-Object System.Text.UTF8Encoding $false
$api = 'http://127.0.0.1:8080/api/google'

function Get-Status {
  $raw = (ssh $PiHost "curl -s $api/status") -join "`n"
  if ($LASTEXITCODE -ne 0) { throw "Could not reach $PiHost over SSH" }
  if (-not $raw) { throw 'PiDisplay is not answering on the Pi; is the pidisplay service running?' }
  $s = $raw | ConvertFrom-Json
  if ($null -eq $s.configured) { throw "Unexpected answer (is PiDisplay deployed with the new calendar?): $raw" }
  return $s
}

if ($ClientId) {
  $ClientId = $ClientId.Trim()
  if ($ClientId -notmatch '\.apps\.googleusercontent\.com$') { throw 'The Client ID ends in .apps.googleusercontent.com (Google Cloud console, APIs & Services, Credentials).' }
  if (-not $ClientSecret) {
    $secure = Read-Host 'Client secret (shown next to the Client ID)' -AsSecureString
    $ClientSecret = [Runtime.InteropServices.Marshal]::PtrToStringAuto([Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure))
  }
  # Sent through SSH's stdin, so the secret never shows up in a command line on either machine.
  $json = ConvertTo-Json -Compress -InputObject ([pscustomobject]@{ clientId = $ClientId; clientSecret = $ClientSecret.Trim() })
  $res = ($json | ssh $PiHost "curl -s -X POST -H 'Content-Type: application/json' --data-binary @- $api/client") -join "`n"
  if ($LASTEXITCODE -ne 0 -or $res -notmatch '"configured":true') { throw "Saving the client on the Pi failed: $res" }
  Write-Host 'Google client saved on the Pi. Now sign in each person: on the display (person icon on the calendar), or here with -Add.'
}

$status = Get-Status
if (-not $status.configured) { throw 'No Google client saved yet. Run: .\deploy\calendar-google.ps1 -ClientId <your Client ID>' }
Write-Host "Client ID on the Pi: $($status.clientId)"
Write-Host '(If Google says "Error 401: invalid_client", this must match the Client ID in Google Cloud > Clients exactly.)'

if ($Add) {
  $busy = Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue
  if ($busy) { throw 'Something on this laptop already uses port 8080. Close it, or sign in on the display instead.' }
  $before = @($status.accounts).Count
  Write-Host 'Opening a tunnel to the Pi and the Google sign-in page...'
  $tunnel = Start-Process ssh -ArgumentList @('-N', '-o', 'ExitOnForwardFailure=yes', '-L', '8080:127.0.0.1:8080', $PiHost) -PassThru -WindowStyle Hidden
  try {
    Start-Sleep -Seconds 3
    if ($tunnel.HasExited) { throw 'The SSH tunnel to the Pi did not start.' }
    Start-Process "$api/login"
    Write-Host 'Pick the Gmail account, tick both calendar permissions, and Continue.'
    Write-Host '("Google hasn''t verified this app" is expected for your own project: Advanced, then Go to ... (unsafe).)'
    Write-Host 'Press Enter here once the browser says "Google Calendar connected".'
    Read-Host | Out-Null
  } finally {
    Stop-Process -Id $tunnel.Id -ErrorAction SilentlyContinue
  }
  $status = Get-Status
  if (@($status.accounts).Count -le $before) { Write-Host 'No new account showed up. If that account was already signed in, it was refreshed instead.' }
}

if (-not @($status.accounts).Count) {
  Write-Host 'No Google accounts signed in yet.'
} else {
  foreach ($a in $status.accounts) {
    $shown = (@($a.calendars) | Where-Object { $_.show } | ForEach-Object { $_.summary }) -join ', '
    $warn = if ($a.error) { "  !! $($a.error)" } else { '' }
    Write-Host ("{0} <{1}>: {2}{3}" -f $a.name, $a.email, $shown, $warn)
  }
}

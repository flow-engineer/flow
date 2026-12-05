# Installs a CLI that `flow cli pack` made, on Windows, for anyone with Node.js. In PowerShell:
#   irm <the address this came from> | iex
# In CMD:
#   powershell -c "irm <the address this came from> | iex"
# It keeps the package in %USERPROFILE%\.<name> (<NAME>_HOME) and adds that folder to the user's PATH.
# Run it again to update. <NAME>_CLI_URL installs another package instead, unchecked.
# `flow cli pack` fills in the values below; Flow's hosting puts the address it is served
# from in place of the base URL's. Windows PowerShell 5.1 and PowerShell 7.
& {
  $ErrorActionPreference = 'Stop'
  $ProgressPreference = 'SilentlyContinue'
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

  $Name = '__FLOW_CLI_NAME__'
  $DisplayName = '__FLOW_CLI_DISPLAY_NAME__'
  $Version = '__FLOW_CLI_VERSION__'
  $Sha256 = '__FLOW_CLI_SHA256__'
  $BaseUrl = '__FLOW_CLI_BASE_URL__'
  $CliUrl = $env:__FLOW_CLI_ENV___CLI_URL
  $Url = if ($CliUrl) { $CliUrl } else { "$BaseUrl/cli/$Name-$Version.tgz" }
  $Prefix = if ($env:__FLOW_CLI_ENV___HOME) { $env:__FLOW_CLI_ENV___HOME } else { Join-Path $HOME ".$Name" }

  function Fail([string]$message) {
    [Console]::Error.WriteLine("$Name install: $message")
    throw "$Name install failed: $message"
  }

  if (-not [IO.Path]::IsPathRooted($Prefix)) { Fail '__FLOW_CLI_ENV___HOME must be an absolute path.' }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js 20.19 or newer is needed. Install it from https://nodejs.org (or: winget install OpenJS.NodeJS.LTS), open a new terminal, then run this again.' }
  $npm = Get-Command npm.cmd -ErrorAction SilentlyContinue
  if (-not $npm) { Fail 'npm is missing. It comes with Node.js from https://nodejs.org.' }
  $nodeVersion = (& node -p 'process.versions.node').Trim()
  $parts = $nodeVersion.Split('.') | ForEach-Object { [int]$_ }
  if ($parts[0] -lt 20 -or ($parts[0] -eq 20 -and $parts[1] -lt 19)) { Fail "Node.js 20.19 or newer is needed; this is v$nodeVersion. Update it from https://nodejs.org, then run this again." }

  # Never shadow or replace another installation of the same command.
  $existing = Get-Command "$Name.cmd" -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($existing -and ([IO.Path]::GetDirectoryName($existing.Source).TrimEnd('\') -ne $Prefix.TrimEnd('\'))) {
    Fail "Another $Name installation is already on PATH at $($existing.Source). Remove it before installing this build."
  }

  $tmp = Join-Path ([IO.Path]::GetTempPath()) ("$Name-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    Write-Host "Downloading the $DisplayName CLI..."
    $tgz = Join-Path $tmp "$Name.tgz"
    try { Invoke-WebRequest -Uri $Url -OutFile $tgz -UseBasicParsing } catch { Fail "Could not download $Url" }
    # The package is checked against the checksum it was packed with, unless <NAME>_CLI_URL chose another.
    if (-not $CliUrl) {
      $actual = (Get-FileHash -Algorithm SHA256 -Path $tgz).Hash.ToLowerInvariant()
      if ($actual -ne $Sha256) { Fail "The download from $Url is not $Name $Version (its checksum differs). Nothing was installed; run this again." }
    }
    & $npm.Source install --global --prefix "$Prefix" "$tgz" --silent --no-fund --no-audit | Out-Null
    if ($LASTEXITCODE -ne 0) { Fail "npm could not install the package (exit $LASTEXITCODE)." }
  } finally {
    Remove-Item -Recurse -Force -Path $tmp -ErrorAction SilentlyContinue
  }
  # On Windows npm puts a global command's shims (.cmd, .ps1) in the prefix folder itself.
  if (-not (Test-Path (Join-Path $Prefix "$Name.cmd"))) { Fail "The install finished but $Prefix\$Name.cmd is missing." }

  # The user's PATH, for new terminals; this terminal's too, so the command works here at once.
  $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
  $entries = @($userPath -split ';' | Where-Object { $_ })
  $ready = $true
  if ($entries -notcontains $Prefix) {
    [Environment]::SetEnvironmentVariable('Path', ((@($Prefix) + $entries) -join ';'), 'User')
    $ready = $false
  }
  if (@($env:Path -split ';') -notcontains $Prefix) { $env:Path = "$Prefix;$env:Path" }

  $installed = (& node -p "require(process.argv[1]).version" (Join-Path $Prefix "node_modules\$Name\package.json") 2>$null)
  Write-Host ''
  Write-Host "Installed $Name $installed in $Prefix"
  if ($ready) { Write-Host "Next: $Name" }
  else { Write-Host "PATH configured. Next: $Name (open a new terminal if this one does not find it)" }
}

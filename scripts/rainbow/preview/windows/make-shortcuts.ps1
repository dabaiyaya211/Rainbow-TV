# Creates two desktop shortcuts for the RainbowTV web preview.
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$desktop = [Environment]::GetFolderPath('Desktop')
$sh = New-Object -ComObject WScript.Shell
$names = @{ 'open-preview.cmd' = ('RainbowTV ' + [char]0x7F51 + [char]0x9875 + [char]0x9884 + [char]0x89C8); 'update-preview.cmd' = ('RainbowTV ' + [char]0x66F4 + [char]0x65B0 + [char]0x9884 + [char]0x89C8) }
foreach ($k in $names.Keys) {
  $lnk = $sh.CreateShortcut((Join-Path $desktop ($names[$k] + '.lnk')))
  $lnk.TargetPath = Join-Path $dir $k
  $lnk.WorkingDirectory = $dir
  $lnk.WindowStyle = 7
  $lnk.Save()
}
Write-Output "Shortcuts created on $desktop"

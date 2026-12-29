Unicode true
!include MUI2.nsh
Name "Cutloose"
OutFile "dist/Cutloose Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\Cutloose"
InstallDirRegKey HKCU "Software\Cutloose" "Dir"
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 32
BrandingText " "
VIProductVersion "2.9.0.0"
VIAddVersionKey ProductName "Cutloose"
VIAddVersionKey FileDescription "Cutloose installer"
VIAddVersionKey FileVersion "2.9.0"
VIAddVersionKey ProductVersion "2.9.0"
VIAddVersionKey LegalCopyright "2026"
!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define U "Software\Microsoft\Windows\CurrentVersion\Uninstall\Cutloose"
!define MUI_FINISHPAGE_RUN "$INSTDIR\Cutloose.exe"
!define MUI_FINISHPAGE_RUN_TEXT "Open Cutloose now"
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
Section
  nsExec::Exec 'taskkill /F /IM Cutloose.exe'
  Sleep 700
  RMDir /r "$INSTDIR\resources\app.asar.unpacked"
  Delete "$INSTDIR\resources\app.asar" ; up to 2.7 the program was one packed file, and Windows would go on starting that one
  RMDir /r "$INSTDIR\resources\app"
  SetOutPath "$INSTDIR"
  File /r "dist/win-unpacked/*"
  WriteUninstaller "$INSTDIR\Uninstall Cutloose.exe"
  CreateShortcut "$SMPROGRAMS\Cutloose.lnk" "$INSTDIR\Cutloose.exe"
  CreateShortcut "$DESKTOP\Cutloose.lnk" "$INSTDIR\Cutloose.exe"
  WriteRegStr HKCU "Software\Cutloose" "Dir" "$INSTDIR"
  WriteRegStr HKCU "${U}" "DisplayName" "Cutloose"
  WriteRegStr HKCU "${U}" "DisplayVersion" "2.9.0"
  WriteRegStr HKCU "${U}" "DisplayIcon" "$INSTDIR\Cutloose.exe"
  WriteRegStr HKCU "${U}" "UninstallString" '"$INSTDIR\Uninstall Cutloose.exe"'
  WriteRegDWORD HKCU "${U}" "EstimatedSize" 625000
  WriteRegStr HKCU "Software\Classes\.cutloose" "" "Cutloose.Project"
  WriteRegStr HKCU "Software\Classes\Cutloose.Project" "" "Cutloose project"
  WriteRegStr HKCU "Software\Classes\Cutloose.Project\DefaultIcon" "" "$INSTDIR\Cutloose.exe,0"
  WriteRegStr HKCU "Software\Classes\Cutloose.Project\shell\open\command" "" '"$INSTDIR\Cutloose.exe" "%1"'
SectionEnd
Section Uninstall
  nsExec::Exec 'taskkill /F /IM Cutloose.exe'
  Sleep 700
  Delete "$SMPROGRAMS\Cutloose.lnk"
  Delete "$DESKTOP\Cutloose.lnk"
  ; remove only what was installed, in case a folder with other files was chosen
  RMDir /r "$INSTDIR\resources"
  RMDir /r "$INSTDIR\locales"
  Delete "$INSTDIR\*.dll"
  Delete "$INSTDIR\*.pak"
  Delete "$INSTDIR\*.bin"
  Delete "$INSTDIR\icudtl.dat"
  Delete "$INSTDIR\vk_swiftshader_icd.json"
  Delete "$INSTDIR\LICENSE.electron.txt"
  Delete "$INSTDIR\LICENSES.chromium.html"
  Delete "$INSTDIR\Cutloose.exe"
  Delete "$INSTDIR\Uninstall Cutloose.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${U}"
  DeleteRegKey HKCU "Software\Classes\.cutloose"
  DeleteRegKey HKCU "Software\Classes\Cutloose.Project"
  DeleteRegKey HKCU "Software\Cutloose"
  DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "app.cutloose.desktop"
SectionEnd

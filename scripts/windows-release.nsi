Unicode true
RequestExecutionLevel user
SetCompressor /SOLID lzma
!include MUI2.nsh
!include FileFunc.nsh
Var UpdateMode
Var RestartMode
!include x64.nsh
!include WinVer.nsh
!define AppKey "Software\Microsoft\Windows\CurrentVersion\Uninstall\local.muse.taskboard"
!define EdgeKey "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
Name "Muse Board ${VERSION}"
OutFile "Muse-Board-${VERSION}-Windows-x64-Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\Muse Board"
BrandingText "Muse Board  ·  Windows x64"
VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "Muse Board"
VIAddVersionKey "FileDescription" "Muse Board 安装程序"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "See LICENSE.txt"
!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_WELCOMEPAGE_TITLE "安装 Muse Board"
!define MUI_WELCOMEPAGE_TEXT "将为当前用户安装 Muse Board ${VERSION}（x64）。请先从系统托盘退出正在运行的版本。$\r$\n$\r$\n如果缺少 Microsoft Edge WebView2 运行时，安装程序将联网安装该组件。$\r$\n$\r$\n安装路径为 $INSTDIR。"
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipUpdatePage
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\Muse Board.exe"
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "创建桌面快捷方式"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION DesktopLink
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipUpdatePage
!insertmacro MUI_PAGE_FINISH
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"
Function .onInit
  SetShellVarContext current
  ${GetParameters} $0
  ClearErrors
  ${GetOptions} $0 "/UPDATE" $1
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
    SetAutoClose true
    ClearErrors
    ${GetOptions} $0 "/R" $1
    ${IfNot} ${Errors}
      StrCpy $RestartMode 1
    ${EndIf}
  ${EndIf}
  ClearErrors
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_ICONSTOP "需要 Windows 10 或 11 的 64 位系统。" /SD IDOK
    Abort
  ${EndIf}
FunctionEnd
Function SkipUpdatePage
  ${If} $UpdateMode == 1
    Abort
  ${EndIf}
FunctionEnd
Function .onInstSuccess
  ${If} $RestartMode == 1
    SetOutPath "$INSTDIR"
    Exec '"$INSTDIR\Muse Board.exe"'
  ${EndIf}
FunctionEnd
Function WaitForExit
  StrCpy $1 100
  retry:
  IfFileExists "$INSTDIR\Muse Board.exe" 0 ready
  System::Call 'kernel32::CreateFileW(w "$INSTDIR\Muse Board.exe", i 0x40000000, i 0, p 0, i 3, i 0, p 0) p.r0'
  ${If} $0 != -1
    System::Call 'kernel32::CloseHandle(p r0)'
    Goto ready
  ${EndIf}
  Sleep 200
  IntOp $1 $1 - 1
  IntCmp $1 0 failed failed retry
  failed:
    MessageBox MB_ICONSTOP "无法写入程序文件。请从托盘完全退出 Muse Board，检查安装目录权限后重试。" /SD IDOK
    SetErrorLevel 3
    Abort
  ready:
FunctionEnd
Function DesktopLink
  SetOutPath "$INSTDIR"
  CreateShortcut "$DESKTOP\Muse Board.lnk" "$INSTDIR\Muse Board.exe"
FunctionEnd
Function DetectRuntime
  SetRegView 32
  ReadRegStr $0 HKLM "${EdgeKey}" "pv"
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKCU "${EdgeKey}" "pv"
  ${EndIf}
  SetRegView 64
  ${If} $0 == ""
  ${OrIf} $0 == "0.0.0.0"
    ReadRegStr $0 HKLM "${EdgeKey}" "pv"
  ${EndIf}
  ${If} $0 == "0.0.0.0"
    StrCpy $0 ""
  ${EndIf}
FunctionEnd
Section
  Call WaitForExit
  Call DetectRuntime
  ${If} $0 == ""
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    File "MicrosoftEdgeWebview2Setup.exe"
    DetailPrint "正在联网安装 Microsoft Edge WebView2 运行时…"
    ExecWait '"$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe" /silent /install' $1
    Call DetectRuntime
    ${If} $0 == ""
      MessageBox MB_ICONSTOP "WebView2 安装失败。请检查网络或从微软官网安装 WebView2 Runtime 后重试。" /SD IDOK
      SetErrorLevel 2
      Abort
    ${EndIf}
  ${EndIf}
  SetOutPath "$INSTDIR"
  File "payload\Muse Board.exe"
  File "payload\WebView2Loader.dll"
  File "payload\LICENSE.txt"
  File "payload\DeskBase-LICENSE.txt"
  File "payload\MUSE-BOARD.md"
  File "payload\使用说明.txt"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\Muse Board.lnk" "$INSTDIR\Muse Board.exe"
  WriteRegStr HKCU "${AppKey}" "DisplayName" "Muse Board"
  WriteRegStr HKCU "${AppKey}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${AppKey}" "DisplayIcon" '"$INSTDIR\Muse Board.exe",0'
  WriteRegStr HKCU "${AppKey}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${AppKey}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKCU "${AppKey}" "NoModify" 1
  WriteRegDWORD HKCU "${AppKey}" "NoRepair" 1
SectionEnd
Section "Uninstall"
  SetShellVarContext current
  SetRegView 64
  Delete "$INSTDIR\Muse Board.exe"
  IfFileExists "$INSTDIR\Muse Board.exe" 0 +3
    MessageBox MB_ICONSTOP "请从托盘完全退出 Muse Board 后重试。" /SD IDOK
    Abort
  Delete "$SMPROGRAMS\Muse Board.lnk"
  Delete "$DESKTOP\Muse Board.lnk"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\DeskBase-LICENSE.txt"
  Delete "$INSTDIR\MUSE-BOARD.md"
  Delete "$INSTDIR\使用说明.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKCU "${AppKey}"
SectionEnd

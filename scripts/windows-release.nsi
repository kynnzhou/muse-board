Unicode true
RequestExecutionLevel user
SetCompressor /SOLID lzma
!include MUI2.nsh
!include FileFunc.nsh
Var UpdateMode
Var RestartMode
Var PreviousDir
!include x64.nsh
!include WinVer.nsh
!define AppKey "Software\Microsoft\Windows\CurrentVersion\Uninstall\local.muse.taskboard"
!define EdgeKey "Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
Name "Muse Board ${VERSION}"
OutFile "Muse-Board-${VERSION}-Windows-x64-Setup.exe"
InstallDir "$LOCALAPPDATA\Programs\Muse Board"
BrandingText "Muse Board  ·  Windows x64"
; Keep prerelease labels out of the numeric Windows version.
!searchparse "${VERSION}-" "" VERSION_CORE "-"
VIProductVersion "${VERSION_CORE}.0"
VIAddVersionKey "ProductName" "Muse Board"
VIAddVersionKey "FileDescription" "Muse Board Setup"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "See LICENSE.txt"
!define MUI_ICON "icon.ico"
!define MUI_UNICON "icon.ico"
!define MUI_WELCOMEPAGE_TITLE "$(WelcomeTitle)"
!define MUI_WELCOMEPAGE_TEXT "$(WelcomeBody)"
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipUpdatePage
!insertmacro MUI_PAGE_WELCOME
!define MUI_DIRECTORYPAGE_TEXT_TOP "$(DirectoryBody)"
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipUpdatePage
!define MUI_PAGE_CUSTOMFUNCTION_LEAVE CheckDirectory
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\Muse Board.exe"
!define MUI_FINISHPAGE_SHOWREADME
!define MUI_FINISHPAGE_SHOWREADME_TEXT "$(DesktopText)"
!define MUI_FINISHPAGE_SHOWREADME_FUNCTION DesktopLink
!define MUI_PAGE_CUSTOMFUNCTION_PRE SkipUpdatePage
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "$(KeepData)"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "English"
!insertmacro MUI_LANGUAGE "SimpChinese"
LangString WelcomeTitle ${LANG_ENGLISH} "Install Muse Board"
LangString WelcomeTitle ${LANG_SIMPCHINESE} "安装 Muse Board"
LangString WelcomeBody ${LANG_ENGLISH} "Muse Board ${VERSION} (x64) will be installed for the current user. Quit Muse Board from the tray first.$\r$\n$\r$\nSetup downloads Microsoft Edge WebView2 if missing. You can choose the installation folder next. Changing the folder leaves account data in place."
LangString WelcomeBody ${LANG_SIMPCHINESE} "将为当前用户安装 Muse Board ${VERSION}（x64）。请先从系统托盘退出正在运行的版本。$\r$\n$\r$\n如果缺少 Microsoft Edge WebView2 运行时，安装程序将联网安装该组件。$\r$\n$\r$\n下一步可选择安装目录。更换安装目录不会迁移或删除账号资料。"
LangString DirectoryBody ${LANG_ENGLISH} "Choose a dedicated folder for Muse Board. Moving the installation leaves the old program files in place. Use the new Start menu shortcut."
LangString DirectoryBody ${LANG_SIMPCHINESE} "请选择 Muse Board 的专用文件夹，可点击“浏览”更换磁盘或目录。更换安装位置时旧程序文件会保留，请使用新的开始菜单快捷方式。"
LangString DesktopText ${LANG_ENGLISH} "Create a desktop shortcut"
LangString DesktopText ${LANG_SIMPCHINESE} "创建桌面快捷方式"
LangString Diagnostics ${LANG_ENGLISH} "Startup diagnostics"
LangString Diagnostics ${LANG_SIMPCHINESE} "启动诊断"
LangString KeepData ${LANG_ENGLISH} "This will remove Muse Board and keep local data and media. Quit the app from the tray first."
LangString KeepData ${LANG_SIMPCHINESE} "将卸载 Muse Board，保留本机数据和素材。请先从系统托盘退出程序。"
LangString RequireWindows ${LANG_ENGLISH} "64-bit Windows 10 or 11 is required."
LangString RequireWindows ${LANG_SIMPCHINESE} "需要 Windows 10 或 11 的 64 位系统。"
LangString DedicatedFolder ${LANG_ENGLISH} "Choose a dedicated folder such as D:\Apps\Muse Board."
LangString DedicatedFolder ${LANG_SIMPCHINESE} "请选择磁盘下的专用文件夹，例如 D:\Apps\Muse Board。"
LangString NotEmpty ${LANG_ENGLISH} "Choose an empty folder or the registered Muse Board installation folder."
LangString NotEmpty ${LANG_SIMPCHINESE} "文件夹不为空。请新建一个专用文件夹，或选择已安装的 Muse Board 目录。"
LangString NotWritable ${LANG_ENGLISH} "Choose a folder that the current user can write to."
LangString NotWritable ${LANG_SIMPCHINESE} "当前用户无法写入此目录。请选择有写入权限的文件夹。"
LangString Locked ${LANG_ENGLISH} "Cannot replace program files. Quit Muse Board from the tray and check folder permissions before retrying."
LangString Locked ${LANG_SIMPCHINESE} "无法写入程序文件。请从托盘完全退出 Muse Board，检查安装目录权限后重试。"
LangString InstallingRuntime ${LANG_ENGLISH} "Downloading and installing Microsoft Edge WebView2 Runtime…"
LangString InstallingRuntime ${LANG_SIMPCHINESE} "正在联网安装 Microsoft Edge WebView2 运行时…"
LangString RuntimeFailed ${LANG_ENGLISH} "WebView2 setup failed. Check the connection or install WebView2 Runtime from Microsoft and retry."
LangString RuntimeFailed ${LANG_SIMPCHINESE} "WebView2 安装失败。请检查网络或从微软官网安装 WebView2 Runtime 后重试。"
LangString QuitFirst ${LANG_ENGLISH} "Quit Muse Board from the tray and retry."
LangString QuitFirst ${LANG_SIMPCHINESE} "请从托盘完全退出 Muse Board 后重试。"
Function .onInit
  SetShellVarContext current
  SetRegView 64
  ReadRegStr $PreviousDir HKCU "${AppKey}" "InstallLocation"
  ${If} $PreviousDir != ""
    StrCpy $INSTDIR "$PreviousDir"
  ${EndIf}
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
    MessageBox MB_ICONSTOP "$(RequireWindows)" /SD IDOK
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
Function CheckDirectory
  ${GetRoot} "$INSTDIR" $0
  ${If} $0 == ""
  ${OrIf} $INSTDIR == "$0"
  ${OrIf} $INSTDIR == "$0\"
    MessageBox MB_ICONSTOP "$(DedicatedFolder)" /SD IDOK
    Abort
  ${EndIf}
  ; Do not overwrite another application's uninstaller or shared files.
  ${If} $INSTDIR != $PreviousDir
    FindFirst $1 $2 "$INSTDIR\*"
    loop:
      StrCmp $2 "" done
      StrCmp $2 "." next
      StrCmp $2 ".." next
      FindClose $1
      MessageBox MB_ICONSTOP "$(NotEmpty)" /SD IDOK
      Abort
    next:
      FindNext $1 $2
      Goto loop
    done:
      FindClose $1
  ${EndIf}
  ClearErrors
  CreateDirectory "$INSTDIR"
  IfErrors badDir
  GetTempFileName $0 "$INSTDIR"
  IfErrors badDir
  Delete "$0"
  Return
  badDir:
    MessageBox MB_ICONSTOP "$(NotWritable)" /SD IDOK
    Abort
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
    MessageBox MB_ICONSTOP "$(Locked)" /SD IDOK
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
  Call CheckDirectory
  Call WaitForExit
  Call DetectRuntime
  ${If} $0 == ""
    InitPluginsDir
    SetOutPath "$PLUGINSDIR"
    File "MicrosoftEdgeWebview2Setup.exe"
    DetailPrint "$(InstallingRuntime)"
    ExecWait '"$PLUGINSDIR\MicrosoftEdgeWebview2Setup.exe" /silent /install' $1
    Call DetectRuntime
    ${If} $0 == ""
      MessageBox MB_ICONSTOP "$(RuntimeFailed)" /SD IDOK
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
  File "payload\Diagnose.cmd"
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  CreateShortcut "$SMPROGRAMS\Muse Board.lnk" "$INSTDIR\Muse Board.exe"
  ; A previous installation may have used the other language.
  ${If} $PreviousDir != ""
    Delete "$SMPROGRAMS\Muse Board 启动诊断.lnk"
    Delete "$SMPROGRAMS\Muse Board Startup diagnostics.lnk"
  ${EndIf}
  CreateShortcut "$SMPROGRAMS\Muse Board $(Diagnostics).lnk" "$INSTDIR\Diagnose.cmd"
  ${If} $PreviousDir != ""
  ${AndIf} $PreviousDir != $INSTDIR
  ${AndIf} ${FileExists} "$DESKTOP\Muse Board.lnk"
    Call DesktopLink
  ${EndIf}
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
    MessageBox MB_ICONSTOP "$(QuitFirst)" /SD IDOK
    Abort
  ReadRegStr $0 HKCU "${AppKey}" "InstallLocation"
  ${If} $INSTDIR == $0
    Delete "$SMPROGRAMS\Muse Board.lnk"
    Delete "$SMPROGRAMS\Muse Board 启动诊断.lnk"
    Delete "$SMPROGRAMS\Muse Board Startup diagnostics.lnk"
    Delete "$DESKTOP\Muse Board.lnk"
    DeleteRegKey HKCU "${AppKey}"
  ${EndIf}
  Delete "$INSTDIR\Diagnose.cmd"
  Delete "$INSTDIR\WebView2Loader.dll"
  Delete "$INSTDIR\LICENSE.txt"
  Delete "$INSTDIR\DeskBase-LICENSE.txt"
  Delete "$INSTDIR\MUSE-BOARD.md"
  Delete "$INSTDIR\使用说明.txt"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd

; The app was called "Steam Transfer" before 1.2.0. Its installer used that name for the
; folder, the shortcuts and the entry in Windows' list of apps, so a copy left behind would
; sit next to this one. This takes the old copy away and leaves the user's data alone.
!macro NSIS_HOOK_POSTINSTALL
  StrCpy $R8 "$LOCALAPPDATA\Steam Transfer"
  ${If} ${FileExists} "$R8\steam-transfer.exe"
  ${AndIf} $INSTDIR != $R8
    Delete "$R8\steam-transfer.exe"
    Delete "$R8\uninstall.exe"
    RMDir "$R8"
    StrCpy $R9 0
    ${If} ${FileExists} "$DESKTOP\Steam Transfer.lnk"
      StrCpy $R9 1
    ${EndIf}
    Delete "$SMPROGRAMS\Steam Transfer.lnk"
    Delete "$DESKTOP\Steam Transfer.lnk"
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Steam Transfer"
    DeleteRegKey HKCU "Software\steamtransfer\Steam Transfer"
    ; an update makes no shortcuts by itself, and the old ones are gone
    ${If} $UpdateMode = 1
      CreateShortcut "$SMPROGRAMS\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
      !insertmacro SetLnkAppUserModelId "$SMPROGRAMS\${PRODUCTNAME}.lnk"
      ${If} $R9 = 1
        CreateShortcut "$DESKTOP\${PRODUCTNAME}.lnk" "$INSTDIR\${MAINBINARYNAME}.exe"
        !insertmacro SetLnkAppUserModelId "$DESKTOP\${PRODUCTNAME}.lnk"
      ${EndIf}
      ; the old version reopens the app from its old place, which no longer exists
      Exec '"$INSTDIR\${MAINBINARYNAME}.exe"'
    ${EndIf}
  ${EndIf}
  ; make Windows draw shortcut icons again instead of using the ones it remembers
  Exec '"$SYSDIR\ie4uinit.exe" -show'
!macroend

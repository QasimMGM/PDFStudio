; PDFStudio installer hooks.
; Default install folder: C:\Program Files\QasimMGM\PDFStudio
; (the installer's own default is "Program Files\PDFStudio"; this moves it under the QasimMGM folder)

; Used when this file is read after the installer sets its default folder.
InstallDir "$PROGRAMFILES64\QasimMGM\PDFStudio"

!macro NSIS_HOOK_PREINSTALL
  ; If the folder is still the installer's default, use the QasimMGM one.
  ${If} $INSTDIR == "$PROGRAMFILES64\PDFStudio"
    StrCpy $INSTDIR "$PROGRAMFILES64\QasimMGM\PDFStudio"
  ${EndIf}
  SetOutPath $INSTDIR
!macroend

!macro NSIS_HOOK_POSTINSTALL
!macroend

!macro NSIS_HOOK_PREUNINSTALL
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; remove the QasimMGM folder too, but only when it is empty
  RMDir "$PROGRAMFILES64\QasimMGM"
!macroend

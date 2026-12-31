; PDFStudio installer hooks.
; Default install folder: C:\Program Files\QasimMGM\PDFStudio
; The installer's own default is "Program Files\PDFStudio". The folder page reads $INSTDIR
; before PREINSTALL runs, so the fix has to happen when the installer window is created
; (.onGUIInit, through the Modern UI custom-function hook), i.e. before any page is shown.

Function PDFStudioFixInstDir
  ; Only replace the installer's default; a folder chosen earlier or passed with /D is kept.
  StrCmp $INSTDIR "$PROGRAMFILES64\PDFStudio" 0 +2
    StrCpy $INSTDIR "$PROGRAMFILES64\QasimMGM\PDFStudio"
FunctionEnd

!ifndef MUI_CUSTOMFUNCTION_GUIINIT
  !define MUI_CUSTOMFUNCTION_GUIINIT PDFStudioFixInstDir
!endif

!macro NSIS_HOOK_PREINSTALL
  ; Safety net in case the folder page was skipped (silent install).
  StrCmp $INSTDIR "$PROGRAMFILES64\PDFStudio" 0 +2
    StrCpy $INSTDIR "$PROGRAMFILES64\QasimMGM\PDFStudio"
  SetOutPath $INSTDIR
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; "Print" in the right-click menu of a PDF (Explorer shows it only for programs that register the verb, as Foxit and Adobe do).
  ; The program then opens the file and shows the Windows print dialog (--print) or prints to the named printer (--printto).
  WriteRegStr SHCTX "Software\Classes\PDF\shell\print\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" --print $\"%1$\""
  WriteRegStr SHCTX "Software\Classes\PDF\shell\printto\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" --printto $\"%1$\" $\"%2$\""
!macroend

!macro NSIS_HOOK_PREUNINSTALL
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegKey SHCTX "Software\Classes\PDF\shell\print"
  DeleteRegKey SHCTX "Software\Classes\PDF\shell\printto"
  ; remove the QasimMGM folder too, but only when it is empty
  RMDir "$PROGRAMFILES64\QasimMGM"
!macroend

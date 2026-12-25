/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/explicit-function-return-type -- loaded by Electron with -r */
// Loaded into the main process ahead of the app, for what a test cannot reach
// after launch: a dialog shown before any window exists, and app.relaunch(),
// which would start a second Electron that nothing closes.
//
// Everything it intercepts is appended to E2E_STUB_LOG, one JSON object a line.
const { app, dialog, shell } = require('electron')
const fs = require('fs')

const record = (entry) => fs.appendFileSync(process.env.E2E_STUB_LOG, `${JSON.stringify(entry)}\n`)
const answers = JSON.parse(process.env.E2E_DIALOG_ANSWERS ?? '[]')

dialog.showMessageBox = async (...args) => {
  const { message, detail, buttons } = args.at(-1)
  record({ dialog: { message, detail, buttons } })
  return { response: buttons.indexOf(answers.shift()), checkboxChecked: false }
}
shell.openPath = async (target) => {
  record({ openPath: target })
  return ''
}
app.relaunch = () => record({ relaunch: true })

if (process.env.E2E_PACKAGED) Object.defineProperty(app, 'isPackaged', { get: () => true })

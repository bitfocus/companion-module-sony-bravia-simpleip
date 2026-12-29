// Companion reads the upgrade scripts from an export named `UpgradeScripts`. Packaging main.js by itself only
// exports the class, so Companion would not find them.
import BraviaSimpleIPInstance from './main.js'
import UpgradeScripts from './upgrades.js'

export { UpgradeScripts }
export default BraviaSimpleIPInstance

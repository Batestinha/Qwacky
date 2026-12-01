// Android entry. Import order matters: installChrome defines `chrome` before any upstream module loads.
import './installChrome'
import './appBackground'
import { startFirefoxSync } from './boot'
import '../index'

startFirefoxSync().catch(error => console.error('Firefox Sync failed to start', error))

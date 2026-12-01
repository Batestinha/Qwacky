import { bootAndroid } from './boot'

bootAndroid()
  .then(() => import('../index'))
  .catch(error => {
    console.error('Qwacky failed to start', error)
    document.body.textContent = `Qwacky failed to start: ${error instanceof Error ? error.message : String(error)}`
  })

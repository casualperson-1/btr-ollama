import { applyTheme, readStoredTheme } from './theme';

/**
 * Paint the saved theme before React renders the first frame.
 *
 * This used to be an inline script in index.html. The app's Content Security
 * Policy blocks inline scripts, so the theme was not applied early and the
 * console logged a CSP error. A bundled module keeps the same order without
 * loosening the policy.
 */
applyTheme(readStoredTheme());

/**
 * Sign-in page: kicks off the Spotify authorization-code flow.
 *
 * Loaded only by signin.html. The token exchange itself happens in
 * callback.html, because that is the page Spotify redirects back to.
 *
 * The client id, redirect URI and scopes are NOT hardcoded here - they come
 * from GET /api/config, so .env is the single place they are configured.
 */

const SPOTIFY_AUTH_URL = 'https://accounts.spotify.com/authorize';

/**
 * Show a failure to the user instead of only to the console.
 * The sign-in page is the one place where a silent failure is fatal: there is
 * nothing else on screen to explain why the button did nothing.
 */
function showAuthError(message) {
    console.error(message);

    let banner = document.getElementById('auth-error');
    if (!banner) {
        banner = document.createElement('p');
        banner.id = 'auth-error';
        banner.className = 'signin-card__error';
        banner.setAttribute('role', 'alert');
        const button = document.getElementById('spotify-login');
        if (button && button.parentNode) {
            button.parentNode.insertBefore(banner, button.nextSibling);
        } else {
            document.body.appendChild(banner);
        }
    }
    banner.textContent = message;
}

/** Generate the CSRF `state` value using the platform CSPRNG. */
function generateRandomString(length) {
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('').slice(0, length);
}

/** Fetch the public Spotify config the server holds. */
async function fetchAuthConfig() {
    const response = await fetch('/api/config');
    if (!response.ok) {
        throw new Error(`server returned ${response.status}`);
    }
    const config = await response.json();
    if (!config.clientId) {
        throw new Error('the server has no Spotify client id configured');
    }
    return config;
}

/** Wire up the "Log in with Spotify" button. */
function handleSpotifyLogin() {
    const loginButton = document.getElementById('spotify-login');
    if (!loginButton) {
        console.error('Login button not found on the sign-in page.');
        return;
    }

    loginButton.addEventListener('click', async function (e) {
        e.preventDefault();

        this.classList.add('mv-button--loading');
        this.disabled = true;

        try {
            const { clientId, redirectUri, scopes } = await fetchAuthConfig();

            // Random state, checked in callback.html, guards against CSRF.
            const state = generateRandomString(16);
            localStorage.setItem('spotify_auth_state', state);

            const authUrl = new URL(SPOTIFY_AUTH_URL);
            authUrl.searchParams.set('client_id', clientId);
            authUrl.searchParams.set('response_type', 'code');
            authUrl.searchParams.set('redirect_uri', redirectUri);
            authUrl.searchParams.set('state', state);
            authUrl.searchParams.set('scope', scopes.join(' '));
            authUrl.searchParams.set('show_dialog', 'true');

            window.location.href = authUrl.toString();
        } catch (error) {
            // Re-enable the button; a failure here is almost always "the server
            // isn't running" or "no credentials in .env", both of which are
            // fixable and worth retrying.
            this.classList.remove('mv-button--loading');
            this.disabled = false;
            showAuthError(
                `Could not start sign in: ${error.message}. ` +
                'Check that the server is running and that .env has your Spotify credentials.'
            );
        }
    });
}

document.addEventListener('DOMContentLoaded', handleSpotifyLogin);

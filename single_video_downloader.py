#!/usr/bin/env python3
"""
Single video downloader - for use with Spotify Theater
Downloads a single YouTube video and organizes it by artist/song
"""

import yt_dlp
import os
import sys
import json
import re
import time

# Fix Unicode encoding for Windows console
if sys.platform == 'win32':
    sys.stdout.reconfigure(encoding='utf-8')

def sanitize_folder_name(name):
    """Remove invalid characters from folder/file names"""
    # Remove invalid characters for Windows/Mac/Linux
    invalid_chars = '<>:"/\\|?*'
    for char in invalid_chars:
        name = name.replace(char, '')
    
    # Remove leading/trailing spaces and dots
    name = name.strip('. ')
    
    # Limit length
    if len(name) > 100:
        name = name[:100]
    
    return name

def get_primary_artist(artist_string):
    """Extract the primary artist from artist string"""
    # Handle featuring, ft., &, etc.
    # Take the first artist before any separator
    separators = [' ft.', ' ft ', ' feat.', ' feat ', ' featuring ', ' & ', ', ', ' x ', ' X ']
    
    primary = artist_string
    for sep in separators:
        if sep in primary:
            primary = primary.split(sep)[0]
            break
    
    return primary.strip()

def find_cookie_files():
    """Locate exported cookies.txt files in the likely places.

    The server runs this script with cwd = SP-videos, but a user may drop a freshly
    exported cookie file either there, next to this script, or at the project root, so
    we search all three. A generic 'youtube_cookies.txt' / 'cookies.txt' is preferred
    so users don't have to match a browser-specific name.
    """
    names = [
        'youtube_cookies.txt', 'cookies.txt',
        'youtube_cookies_chrome.txt', 'youtube_cookies_firefox.txt',
        'youtube_cookies_edge.txt', 'youtube_cookies_safari.txt',
        'youtube_cookies_opera.txt',
    ]
    script_dir = os.path.dirname(os.path.abspath(__file__))
    search_dirs = [os.getcwd(), script_dir, os.path.dirname(script_dir)]

    found, seen = [], set()
    for d in search_dirs:
        for n in names:
            p = os.path.join(d, n)
            rp = os.path.abspath(p)
            if rp not in seen and os.path.isfile(p):
                seen.add(rp)
                found.append(p)
    return found


def cookie_file_has_login(path):
    """Heuristic: does this cookies.txt contain YouTube *login* cookies?

    Visitor-only cookie files (no SID/SAPISID/LOGIN_INFO) cannot pass the age gate, so
    we warn the user when a cookie file is present but useless.
    """
    try:
        markers = ('__Secure-3PSID', 'SAPISID', 'LOGIN_INFO', 'SSID', '\tSID\t')
        with open(path, 'r', encoding='utf-8', errors='ignore') as f:
            text = f.read()
        return any(m in text for m in markers)
    except Exception:
        return False


def cookie_file_is_expired(path):
    """True if every dated cookie in the file has already expired.

    Netscape format: domain \\t flag \\t path \\t secure \\t expiry \\t name \\t value.
    A session cookie (expiry 0) means we can't say it's expired, so return False.
    """
    try:
        now = time.time()
        latest = 0.0
        with open(path, 'r', encoding='utf-8', errors='ignore') as f:
            for line in f:
                line = line.rstrip('\n')
                if not line or line.startswith('#'):
                    continue
                parts = line.split('\t')
                if len(parts) >= 5:
                    try:
                        exp = float(parts[4])
                    except ValueError:
                        continue
                    if exp == 0:
                        return False  # session cookie present
                    latest = max(latest, exp)
        return latest != 0 and latest < now
    except Exception:
        return False


def cleanup_temp_files(downloads_dir):
    """Clean up temporary and partial download files"""
    temp_extensions = ['.part', '.ytdl', '.temp', '.tmp']
    
    if not os.path.exists(downloads_dir):
        return
        
    for file in os.listdir(downloads_dir):
        file_path = os.path.join(downloads_dir, file)
        
        # Remove temp files
        if any(file.endswith(ext) for ext in temp_extensions):
            try:
                os.remove(file_path)
            except:
                pass
        
        # Remove empty files
        elif os.path.isfile(file_path) and os.path.getsize(file_path) == 0:
            try:
                os.remove(file_path)
            except:
                pass

def download_single_video(url, song_name, artist_name, download_type='video'):
    """Download YouTube video and organize it by artist/song"""
    
    try:
        # Create downloads folder
        downloads_dir = "downloads"
        os.makedirs(downloads_dir, exist_ok=True)
        
        # Sanitize names
        safe_song_name = sanitize_folder_name(song_name)
        safe_artist_name = sanitize_folder_name(get_primary_artist(artist_name))
        
        # Create artist folder
        artist_folder = os.path.join(downloads_dir, safe_artist_name)
        os.makedirs(artist_folder, exist_ok=True)
        
        # Set up base yt-dlp options
        if download_type == 'audio':
            base_opts = {
                'format': 'bestaudio/best',
                'postprocessors': [{
                    'key': 'FFmpegExtractAudio',
                    'preferredcodec': 'mp3',
                    'preferredquality': '320',
                }],
                'outtmpl': os.path.join(artist_folder, f"{safe_song_name}.%(ext)s"),
                'quiet': True,
                'no_warnings': True,
                'no_progress': True,
                'ignoreerrors': False,
                'socket_timeout': 30,
                'retries': 10,
                'fragment_retries': 10,
                'file_access_retries': 5,
                'extractor_retries': 3,
                'keepvideo': False,
                'noplaylist': True,
            }
        else:
            base_opts = {
                'format': 'bestvideo+bestaudio/best',
                'merge_output_format': 'mp4',
                'outtmpl': os.path.join(artist_folder, f"{safe_song_name}.%(ext)s"),
                'quiet': True,
                'no_warnings': True,
                'no_progress': True,
                'ignoreerrors': False,
                'socket_timeout': 30,
                'retries': 10,
                'fragment_retries': 10,
                'file_access_retries': 5,
                'extractor_retries': 3,
                'noplaylist': True,
            }

        # Build the list of download strategies, most-likely-to-succeed first.
        #
        # The vast majority of music videos are public and download with NO cookies,
        # so that is tried first (fast, reliable). Cookies are only needed for
        # age-restricted videos, so they come afterwards. Browser-cookie extraction is
        # unreliable on Windows (DPAPI / locked cookie DB while the browser is open),
        # so exported cookie files are preferred over live browser extraction.
        skip_formats = {'youtube': {'skip': ['dash', 'hls']}}
        download_attempts = []

        # 1. No cookies — works for nearly all public videos
        download_attempts.append(('no-cookies', dict(base_opts)))

        # 2. Exported cookie files, if present (best option for age-restricted on Windows)
        for cookie_file in find_cookie_files():
            if not cookie_file_has_login(cookie_file):
                print(f"WARNING: cookie file '{cookie_file}' has no YouTube login cookies "
                      f"(visitor-only) — it cannot pass the age gate.", file=sys.stderr)
            elif cookie_file_is_expired(cookie_file):
                print(f"WARNING: cookie file '{cookie_file}' is EXPIRED — export fresh cookies.",
                      file=sys.stderr)
            else:
                print(f"Found usable cookie file: {cookie_file}", file=sys.stderr)
            download_attempts.append((f'cookiefile:{os.path.basename(cookie_file)}', {
                **base_opts,
                'cookiefile': cookie_file,
                'extractor_args': skip_formats,
            }))

        # 3. Live browser cookies as a last resort (often fails on Windows)
        for browser in ['chrome', 'firefox', 'edge']:
            download_attempts.append((f'browser:{browser}', {
                **base_opts,
                'cookiesfrombrowser': (browser, None, None, None),
                'extractor_args': skip_formats,
            }))

        # Try each strategy until one succeeds
        last_error = ''
        age_gated = False
        for label, ydl_opts in download_attempts:
            try:
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    info = ydl.extract_info(url, download=True)

                if not info:
                    print(f"Attempt '{label}' returned no info", file=sys.stderr)
                    continue

                # Determine the downloaded filename.
                #
                # merge_output_format='mp4' is a preference, not a guarantee:
                # when the selected streams cannot be muxed into MP4 yt-dlp
                # falls back to .mkv or .webm. Looking only for .mp4 made a
                # perfectly good download read as a failure, so the loop moved
                # on and re-downloaded the whole video on every later strategy.
                if download_type == 'audio':
                    candidates = ['.mp3', '.m4a', '.opus', '.webm']
                else:
                    candidates = ['.mp4', '.mkv', '.webm', '.m4v', '.mov']

                expected_file = None
                for extension in candidates:
                    candidate = os.path.join(artist_folder, f"{safe_song_name}{extension}")
                    if os.path.exists(candidate) and os.path.getsize(candidate) > 1024:
                        expected_file = candidate
                        break

                # Validate the downloaded file
                if expected_file:
                    file_size = os.path.getsize(expected_file) / (1024 * 1024)
                    relative_path = os.path.join('downloads', safe_artist_name, os.path.basename(expected_file)).replace('\\', '/')
                    print(f"Attempt '{label}' succeeded", file=sys.stderr)
                    return {
                        'success': True,
                        'file_path': relative_path,
                        'file_size_mb': file_size,
                        'title': info.get('title', song_name),
                        'message': f'Video downloaded successfully to {safe_artist_name}/{os.path.basename(expected_file)}'
                    }
                else:
                    print(f"Attempt '{label}' produced no valid file", file=sys.stderr)
                    continue

            except Exception as e:
                last_error = str(e)
                if 'confirm your age' in last_error.lower() or 'age-restricted' in last_error.lower():
                    age_gated = True
                print(f"Attempt '{label}' failed: {last_error[:150]}", file=sys.stderr)
                continue

        # All strategies failed — report the actual reason instead of always blaming age.
        lower_err = last_error.lower()
        if age_gated:
            return {
                'success': False,
                'age_restricted': True,
                'error': ('This video is age-restricted and needs your YouTube login cookies. '
                          'Export them to a file named "youtube_cookies.txt" inside the SP-videos '
                          'folder, then try again. Easiest: install the "Get cookies.txt LOCALLY" '
                          'browser extension, open youtube.com while signed in, export, and save it '
                          'as SP-videos/youtube_cookies.txt. (Your current cookie file is expired or '
                          'has no login cookies.) Or pick a non-age-restricted video.')
            }
        if '403' in lower_err or 'forbidden' in lower_err:
            hint = ('YouTube returned 403 Forbidden. This usually means yt-dlp is out of date — '
                    'run: python -m pip install -U yt-dlp')
        elif 'private' in lower_err or 'unavailable' in lower_err or 'removed' in lower_err:
            hint = 'The video appears to be private, removed, or region-blocked.'
        else:
            hint = 'Try a different video, or update yt-dlp: python -m pip install -U yt-dlp'

        return {
            'success': False,
            'error': f'All download methods failed. Last error: {last_error or "unknown"}. {hint}'
        }
    
    except Exception as e:
        return {
            'success': False,
            'error': str(e)
        }
    finally:
        # Clean up temp files
        cleanup_temp_files(downloads_dir)

def main():
    # stdout is this script's RESULT CHANNEL: the caller parses it as a single
    # JSON object. yt-dlp does not honour quiet/no_progress for fragmented
    # (DASH) downloads and writes carriage-return progress bars straight to
    # stdout anyway - one real download emitted 21KB of it, 300 CRs and a single
    # newline, which buried the JSON and made a successful download look like a
    # parse failure.
    #
    # So: swap stdout for stderr while the work happens, and write the JSON to
    # the real stdout at the very end. Anything that prints during the download,
    # from yt-dlp or from us, lands on stderr where it belongs.
    real_stdout = sys.stdout
    sys.stdout = sys.stderr

    def emit(result):
        """Write the one and only line of real stdout."""
        print(json.dumps(result), file=real_stdout)
        real_stdout.flush()

    try:
        # Get input from command line arguments or stdin
        if len(sys.argv) >= 4:
            # Command line arguments: url, song_name, artist_name, [download_type]
            url = sys.argv[1]
            song_name = sys.argv[2]
            artist_name = sys.argv[3]
            download_type = sys.argv[4] if len(sys.argv) > 4 else 'video'
        else:
            # Get input from stdin (JSON format)
            input_data = json.loads(sys.stdin.read())
            url = input_data.get('url', '')
            song_name = input_data.get('song_name', '')
            artist_name = input_data.get('artist_name', '')
            download_type = input_data.get('download_type', 'video')
        
        if not url or not song_name or not artist_name:
            result = {
                'success': False,
                'error': 'URL, song_name, and artist_name are required'
            }
        else:
            result = download_single_video(url, song_name, artist_name, download_type)

        emit(result)

    except Exception as e:
        emit({
            'success': False,
            'error': f'Script error: {str(e)}'
        })
    finally:
        sys.stdout = real_stdout

if __name__ == "__main__":
    main()

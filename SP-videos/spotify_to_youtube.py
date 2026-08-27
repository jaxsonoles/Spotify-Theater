import spotipy
from spotipy.oauth2 import SpotifyOAuth
from youtubesearchpython import VideosSearch
import os
import time
import sys

# Fix Unicode encoding for Windows console
if sys.platform == 'win32':
    sys.stdout.reconfigure(encoding='utf-8')

# Spotify API credentials come from the .env file at the repo root, so nothing
# secret lives in source. See .env.example for the keys and how to get them.
def _load_env():
    """Minimal .env reader, so this script needs no extra dependency."""
    env_path = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), '.env')
    if not os.path.exists(env_path):
        return
    with open(env_path, 'r', encoding='utf-8') as handle:
        for line in handle:
            line = line.strip()
            if not line or line.startswith('#') or '=' not in line:
                continue
            key, _, value = line.partition('=')
            os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


_load_env()

SPOTIFY_CLIENT_ID = os.environ.get('SPOTIFY_CLIENT_ID')
SPOTIFY_CLIENT_SECRET = os.environ.get('SPOTIFY_CLIENT_SECRET')
# This tool runs its own local callback listener, separate from the web app's.
SPOTIFY_REDIRECT_URI = os.environ.get('SPOTIFY_BATCH_REDIRECT_URI', 'http://127.0.0.1:8888/callback')

if not SPOTIFY_CLIENT_ID or not SPOTIFY_CLIENT_SECRET:
    print("Missing SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET.")
    print("Copy .env.example to .env at the repo root and fill them in.")
    print(f"Also add {SPOTIFY_REDIRECT_URI} as a Redirect URI on your Spotify app.")
    sys.exit(1)

def authenticate_spotify():
    """Authenticate with Spotify API"""
    print("Authenticating with Spotify...")
    sp = spotipy.Spotify(auth_manager=SpotifyOAuth(
        client_id=SPOTIFY_CLIENT_ID,
        client_secret=SPOTIFY_CLIENT_SECRET,
        redirect_uri=SPOTIFY_REDIRECT_URI,
        scope="playlist-read-private playlist-read-collaborative"
    ))
    return sp

def get_all_playlists(sp):
    """Fetch all playlists from the user's library"""
    print("\nFetching your playlist names (not the songs yet)...")
    playlists = []
    results = sp.current_user_playlists(limit=50)
    
    while results:
        playlists.extend(results['items'])
        print(f"  Found {len(playlists)} playlists so far...", end='\r')
        if results['next']:
            results = sp.next(results)
        else:
            break
    
    print(f"  Found {len(playlists)} playlists total!     ")
    return playlists

def get_playlist_tracks(sp, playlist_id):
    """Get all tracks from a specific playlist"""
    tracks = []
    results = sp.playlist_tracks(playlist_id, limit=100)
    
    while results:
        for item in results['items']:
            if item['track'] is not None:
                track = item['track']
                artist_names = ', '.join([artist['name'] for artist in track['artists']])
                tracks.append({
                    'name': track['name'],
                    'artist': artist_names,
                    'album': track['album']['name']
                })
        
        if results['next']:
            results = sp.next(results)
        else:
            break
    
    return tracks

def search_youtube(song_name, artist_name):
    """Search for a song on YouTube without using the API"""
    try:
        # Search for the song on YouTube
        search_query = f"{song_name} {artist_name}"
        videos_search = VideosSearch(search_query, limit=1)
        results = videos_search.result()
        
        if results['result']:
            video = results['result'][0]
            return video['link']
        else:
            return None
    except Exception as e:
        print(f"    Error searching for '{song_name}': {e}")
        return None

def select_playlists(playlists):
    """Allow user to select which playlists to process"""
    print("\n" + "="*60)
    print("YOUR SPOTIFY PLAYLISTS")
    print("="*60)
    
    for idx, playlist in enumerate(playlists, 1):
        track_count = playlist['tracks']['total']
        print(f"{idx}. {playlist['name']} ({track_count} songs)")
    
    print("\nEnter playlist numbers separated by commas (e.g., 1,3,5)")
    print("Or enter 'all' to select all playlists")
    
    while True:
        selection = input("\nYour selection: ").strip().lower()
        
        if selection == 'all':
            return playlists
        
        try:
            indices = [int(x.strip()) for x in selection.split(',')]
            selected = [playlists[i-1] for i in indices if 1 <= i <= len(playlists)]
            
            if selected:
                return selected
            else:
                print("Invalid selection. Please try again.")
        except (ValueError, IndexError):
            print("Invalid input. Please enter numbers separated by commas.")

def process_playlists(sp, selected_playlists):
    """Process selected playlists and create text files with YouTube links"""
    output_dir = "youtube_links"
    os.makedirs(output_dir, exist_ok=True)
    
    for playlist in selected_playlists:
        playlist_name = playlist['name']
        playlist_id = playlist['id']
        
        print(f"\n{'='*60}")
        print(f"Processing: {playlist_name}")
        print(f"{'='*60}")
        
        # Get all tracks
        tracks = get_playlist_tracks(sp, playlist_id)
        print(f"Found {len(tracks)} tracks")
        
        # Create safe filename
        safe_filename = "".join(c for c in playlist_name if c.isalnum() or c in (' ', '-', '_')).rstrip()
        output_file = os.path.join(output_dir, f"{safe_filename}.txt")
        
        # Process each track and write to file
        with open(output_file, 'w', encoding='utf-8') as f:
            f.write(f"Playlist: {playlist_name}\n")
            f.write(f"Total Songs: {len(tracks)}\n")
            f.write(f"{'='*60}\n\n")
            
            success_count = 0
            
            for idx, track in enumerate(tracks, 1):
                song_name = track['name']
                artist_name = track['artist']
                
                print(f"  [{idx}/{len(tracks)}] Searching: {song_name} - {artist_name}")
                
                youtube_link = search_youtube(song_name, artist_name)
                
                if youtube_link:
                    f.write(f"{idx}. {song_name} - {artist_name}\n")
                    f.write(f"   {youtube_link}\n\n")
                    success_count += 1
                else:
                    f.write(f"{idx}. {song_name} - {artist_name}\n")
                    f.write(f"   [NOT FOUND]\n\n")
                
                # Small delay to avoid rate limiting
                time.sleep(0.5)
            
            f.write(f"\n{'='*60}\n")
            f.write(f"Successfully found: {success_count}/{len(tracks)} songs\n")
        
        print(f"\n[DONE] Saved to: {output_file}")
        print(f"  Successfully found: {success_count}/{len(tracks)} songs")

def main():
    print("="*60)
    print("SPOTIFY TO YOUTUBE LINK GENERATOR")
    print("="*60)
    
    # Check if credentials are set
    if SPOTIFY_CLIENT_ID == 'your_client_id_here':
        print("\n! ERROR: Please set up your Spotify API credentials first!")
        print("\nInstructions:")
        print("1. Go to https://developer.spotify.com/dashboard")
        print("2. Create a new app")
        print("3. Copy the Client ID and Client Secret")
        print("4. Edit this file and replace 'your_client_id_here' and 'your_client_secret_here'")
        print("5. In your Spotify app settings, add 'http://localhost:8888/callback' as a Redirect URI")
        return
    
    try:
        # Authenticate with Spotify
        sp = authenticate_spotify()
        
        # Get all playlists
        playlists = get_all_playlists(sp)
        
        if not playlists:
            print("\nNo playlists found in your library.")
            return
        
        # Let user select playlists
        selected = select_playlists(playlists)
        
        if not selected:
            print("\nNo playlists selected. Exiting.")
            return
        
        # NOW we'll fetch the songs from selected playlists and find YouTube links
        print(f"\n\n{'='*60}")
        print(f"NOW fetching songs from {len(selected)} selected playlist(s)...")
        print(f"This is when it takes time - finding YouTube links for each song")
        print(f"{'='*60}")
        process_playlists(sp, selected)
        
        print("\n" + "="*60)
        print("ALL DONE!")
        print(f"Check the 'youtube_links' folder for your files.")
        print("="*60)
        
    except Exception as e:
        print(f"\n! Error: {e}")
        print("\nMake sure you've set up your Spotify credentials correctly.")

if __name__ == "__main__":
    main()


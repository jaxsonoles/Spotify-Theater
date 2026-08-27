import yt_dlp
import os
import sys
import re
from pathlib import Path
from download_tracker import DownloadTracker

# Fix Unicode encoding for Windows console
if sys.platform == 'win32':
    sys.stdout.reconfigure(encoding='utf-8')

def get_available_playlists():
    """Get all playlist text files from youtube_links folder"""
    youtube_links_dir = "youtube_links"
    
    if not os.path.exists(youtube_links_dir):
        return []
    
    playlists = []
    for file in os.listdir(youtube_links_dir):
        if file.endswith('.txt'):
            playlists.append(file)
    
    return sorted(playlists)

def parse_playlist_file(file_path):
    """Parse playlist file and extract song info with YouTube URLs"""
    songs = []
    
    try:
        with open(file_path, 'r', encoding='utf-8') as f:
            lines = f.readlines()
    except FileNotFoundError:
        print(f"\n! Error: File '{file_path}' not found.")
        return []
    
    current_song = None
    
    for line in lines:
        line = line.strip()
        
        # Skip empty lines and separators
        if not line or line.startswith('=') or line.startswith('Playlist:') or line.startswith('Total Songs:') or line.startswith('Successfully found:'):
            continue
        
        # Check if it's a song line (starts with number)
        if re.match(r'^\d+\.', line):
            # Extract song name and artist
            # Format: "1. Song Name - Artist Name"
            match = re.match(r'^\d+\.\s*(.+?)\s*-\s*(.+)$', line)
            if match:
                song_name = match.group(1).strip()
                artist_name = match.group(2).strip()
                current_song = {
                    'song': song_name,
                    'artist': artist_name,
                    'url': None
                }
        
        # Check if it's a YouTube URL
        elif ('youtube.com' in line or 'youtu.be' in line) and current_song:
            current_song['url'] = line
            songs.append(current_song)
            current_song = None
        
        # Check if it's [NOT FOUND]
        elif '[NOT FOUND]' in line and current_song:
            # Skip this song
            current_song = None
    
    return songs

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

def download_with_fallback(url, downloads_dir, song_name, artist_name, download_type='video', max_retries=3):
    """Download video with multiple format fallbacks and retry logic"""
    
    # Create a custom filename using the actual song name from playlist
    safe_song_name = sanitize_folder_name(song_name)
    safe_artist_name = sanitize_folder_name(get_primary_artist(artist_name))
    
    # Define format preferences - simplified to work with all YouTube restrictions
    if download_type == 'audio':
        format_options = [
            'bestaudio/best',
        ]
    else:
        format_options = [
            'bestvideo+bestaudio/best',  # Best video + audio, let yt-dlp choose best method
        ]
    
    # Try each format option
    for format_idx, format_str in enumerate(format_options):
        for retry in range(max_retries):
            try:
                # Set up yt-dlp options for this attempt
                if download_type == 'audio':
                    ydl_opts = {
                        'format': format_str,
                        'postprocessors': [{
                            'key': 'FFmpegExtractAudio',
                            'preferredcodec': 'mp3',
                            'preferredquality': '320',
                        }],
                        'outtmpl': os.path.join(downloads_dir, f"{safe_song_name}.%(ext)s"),
                        'quiet': True,
                        'no_warnings': True,
                        'ignoreerrors': False,
                        'socket_timeout': 30,
                        'retries': 10,
                        'fragment_retries': 10,
                        'file_access_retries': 5,
                        'extractor_retries': 3,
                        'nocheckcertificate': True,
                        'prefer_ffmpeg': True,
                        'keepvideo': False,
                    }
                else:
                    ydl_opts = {
                        'format': format_str,
                        'merge_output_format': 'mp4',
                        'outtmpl': os.path.join(downloads_dir, f"{safe_song_name}.%(ext)s"),
                        'quiet': True,
                        'no_warnings': True,
                        'ignoreerrors': False,
                        'socket_timeout': 30,
                        'retries': 10,
                        'fragment_retries': 10,
                        'file_access_retries': 5,
                        'extractor_retries': 3,
                        'nocheckcertificate': True,
                        'prefer_ffmpeg': True,
                    }
                
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    # Download the video
                    info = ydl.extract_info(url, download=True)
                    
                    if info:
                        # Determine expected filename using our custom name
                        if download_type == 'audio':
                            expected_file = os.path.join(downloads_dir, f"{safe_song_name}.mp3")
                        else:
                            expected_file = os.path.join(downloads_dir, f"{safe_song_name}.mp4")
                        
                        # Validate the downloaded file
                        if os.path.exists(expected_file) and os.path.getsize(expected_file) > 1024:  # At least 1KB
                            return expected_file, safe_song_name
                        else:
                            # Clean up empty or tiny files
                            if os.path.exists(expected_file):
                                os.remove(expected_file)
                            
                            if retry < max_retries - 1:
                                print(f"    Retry {retry + 1}/{max_retries} (empty file)...")
                                continue
                            
            except Exception as e:
                error_msg = str(e)
                
                # If it's the last retry with this format, try next format
                if retry == max_retries - 1:
                    if format_idx < len(format_options) - 1:
                        print(f"    Trying fallback format {format_idx + 2}/{len(format_options)}...")
                    break
                else:
                    print(f"    Retry {retry + 1}/{max_retries} ({error_msg[:50]})...")
                    continue
    
    # All attempts failed
    return None, None

def cleanup_temp_files(downloads_dir):
    """Clean up temporary and partial download files"""
    temp_extensions = ['.part', '.ytdl', '.temp', '.tmp']
    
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

def check_if_already_downloaded(song_name, artist_name, downloads_dir, download_type='video'):
    """Check if a song already exists in the artist's folder"""
    # Get primary artist for folder
    primary_artist = get_primary_artist(artist_name)
    safe_artist_name = sanitize_folder_name(primary_artist)
    artist_folder = os.path.join(downloads_dir, safe_artist_name)
    
    if not os.path.exists(artist_folder):
        return None
    
    # Expected extension
    ext = '.mp3' if download_type == 'audio' else '.mp4'
    
    # Create expected filename using the same sanitization as download function
    safe_song_name = sanitize_folder_name(song_name)
    expected_filename = f"{safe_song_name}{ext}"
    expected_path = os.path.join(artist_folder, expected_filename)
    
    # Check if exact match exists
    if os.path.exists(expected_path):
        return expected_path
    
    # List all files in artist folder for fallback comparison
    try:
        files = os.listdir(artist_folder)
        
        # Normalize song name for comparison
        normalized_song = song_name.lower().strip()
        
        for file in files:
            if file.endswith(ext):
                # Check if song name is in the filename
                normalized_file = file.lower()
                
                # Simple check: if most of the song name appears in the filename
                if normalized_song in normalized_file or normalized_file.startswith(normalized_song[:20]):
                    return os.path.join(artist_folder, file)
    except:
        pass
    
    return None

def download_playlist(playlist_file, download_type='video'):
    """Download all songs from a playlist and organize by artist"""
    
    print(f"\n{'='*60}")
    print(f"Parsing playlist: {playlist_file}")
    print(f"{'='*60}")
    
    file_path = os.path.join("youtube_links", playlist_file)
    songs = parse_playlist_file(file_path)
    
    if not songs:
        print("\n! No songs with YouTube links found in this playlist.")
        return
    
    print(f"Found {len(songs)} songs to download")
    
    # Initialize download tracker
    tracker = DownloadTracker()
    
    # Create downloads folder
    downloads_dir = "downloads"
    os.makedirs(downloads_dir, exist_ok=True)
    
    success_count = 0
    failed_count = 0
    skipped_count = 0
    failed_songs = []
    
    print(f"\n{'='*60}")
    print(f"Checking for existing downloads and downloading new ones...")
    print(f"{'='*60}\n")
    
    for idx, song_info in enumerate(songs, 1):
        song_name = song_info['song']
        artist_name = song_info['artist']
        url = song_info['url']
        
        print(f"[{idx}/{len(songs)}] {song_name} - {artist_name}")
        
        # Check if already downloaded using tracker
        existing_download = tracker.is_already_downloaded(song_name, artist_name)
        
        if existing_download:
            print(f"  -> ALREADY EXISTS (tracked): {existing_download['file_path']} ({existing_download['file_size_mb']} MB)")
            skipped_count += 1
            print()
            continue
        
        # Also check filesystem as backup
        existing_file = check_if_already_downloaded(song_name, artist_name, downloads_dir, download_type)
        
        if existing_file:
            file_size = os.path.getsize(existing_file) / (1024 * 1024)  # Convert to MB
            primary_artist = get_primary_artist(artist_name)
            safe_artist_name = sanitize_folder_name(primary_artist)
            print(f"  -> ALREADY EXISTS (found on disk): {safe_artist_name}/{os.path.basename(existing_file)} ({file_size:.1f} MB)")
            # Add to tracker since it wasn't tracked
            tracker.add_successful_download(song_name, artist_name, existing_file, file_size)
            skipped_count += 1
            print()
            continue
        
        # Download with fallback logic
        downloaded_file, title = download_with_fallback(url, downloads_dir, song_name, artist_name, download_type)
        
        if downloaded_file and os.path.exists(downloaded_file):
            try:
                # Get primary artist for folder organization
                primary_artist = get_primary_artist(artist_name)
                safe_artist_name = sanitize_folder_name(primary_artist)
                
                # Create artist folder
                artist_folder = os.path.join(downloads_dir, safe_artist_name)
                os.makedirs(artist_folder, exist_ok=True)
                
                # Move file to artist folder (file already has correct name from download_with_fallback)
                filename = os.path.basename(downloaded_file)
                new_path = os.path.join(artist_folder, filename)
                
                # Handle duplicate filenames
                counter = 1
                base_name, ext = os.path.splitext(filename)
                while os.path.exists(new_path):
                    new_filename = f"{base_name} ({counter}){ext}"
                    new_path = os.path.join(artist_folder, new_filename)
                    counter += 1
                
                os.rename(downloaded_file, new_path)
                file_size = os.path.getsize(new_path) / (1024 * 1024)  # Convert to MB
                print(f"  -> SUCCESS! Saved to: {safe_artist_name}/{os.path.basename(new_path)} ({file_size:.1f} MB)")
                
                # Add to tracker
                tracker.add_successful_download(song_name, artist_name, new_path, file_size)
                success_count += 1
            except Exception as e:
                print(f"  -> Error organizing file: {e}")
                failed_count += 1
                failed_songs.append(f"{song_name} - {artist_name}")
                # Add to failed tracker
                tracker.add_failed_download(song_name, artist_name, str(e))
        else:
            print(f"  -> FAILED after all retry attempts")
            failed_count += 1
            failed_songs.append(f"{song_name} - {artist_name}")
            # Add to failed tracker
            tracker.add_failed_download(song_name, artist_name, "Download failed")
        
        # Clean up temp files after each download
        cleanup_temp_files(downloads_dir)
        print()
    
    # Generate final report
    print("="*60)
    print("PLAYLIST DOWNLOAD COMPLETE!")
    print(f"Successfully downloaded: {success_count}/{len(songs)}")
    if skipped_count > 0:
        print(f"Already existed (skipped): {skipped_count}")
    if failed_count > 0:
        print(f"Failed: {failed_count}")
        print("\nFailed downloads:")
        for song in failed_songs:
            print(f"  - {song}")
    
    # Show tracker statistics
    stats = tracker.get_statistics()
    print(f"\nTotal tracked downloads: {stats['total_downloads']}")
    print(f"Total failures tracked: {stats['failed_count']}")
    
    # Export text report
    tracker.export_to_text()
    print(f"\nDetailed report saved to: download_report.txt")
    print(f"Download history saved to: download_history.json")
    
    print(f"\nAll songs organized by artist in: {downloads_dir}/")
    print("="*60)

def select_playlist():
    """Allow user to select a playlist"""
    playlists = get_available_playlists()
    
    if not playlists:
        print("\n! No playlist files found in 'youtube_links' folder.")
        print("Please run 'spotify_to_youtube.py' first to generate playlists.")
        return None
    
    print("\n" + "="*60)
    print("AVAILABLE PLAYLISTS")
    print("="*60)
    
    for idx, playlist in enumerate(playlists, 1):
        # Remove .txt extension for display
        display_name = playlist.replace('.txt', '')
        print(f"{idx}. {display_name}")
    
    print("\nEnter the number of the playlist you want to download:")
    
    while True:
        try:
            choice = input("> ").strip()
            choice_num = int(choice)
            
            if 1 <= choice_num <= len(playlists):
                return playlists[choice_num - 1]
            else:
                print(f"Please enter a number between 1 and {len(playlists)}")
        except ValueError:
            print("Please enter a valid number")

def main():
    print("="*60)
    print("PLAYLIST DOWNLOADER & ORGANIZER")
    print("="*60)
    
    # Select playlist
    playlist_file = select_playlist()
    
    if not playlist_file:
        return
    
    # Ask for download type
    print("\nWhat do you want to download?")
    print("1. Video + Audio (MP4 - Best Quality)")
    print("2. Audio Only (MP3 - 320kbps)")
    
    choice = input("\nYour choice (1 or 2): ").strip()
    
    if choice == '2':
        download_type = 'audio'
    else:
        download_type = 'video'
    
    # Download and organize
    download_playlist(playlist_file, download_type)

if __name__ == "__main__":
    main()


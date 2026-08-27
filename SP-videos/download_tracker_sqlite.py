import os
from pathlib import Path
from datetime import datetime
from typing import Optional, Dict
import logging
from music_database import MusicDatabase

logger = logging.getLogger(__name__)

class DownloadTrackerSQLite:
    """SQLite-based download tracker for music videos"""
    
    def __init__(self, db_path='music_library.db'):
        self.db = MusicDatabase(db_path)
        self.tracker_file = 'download_history.json'  # Keep for backup
    
    def add_successful_download(self, song_name: str, artist_name: str, 
                              file_path: str, file_size_mb: float,
                              spotify_id: str = None, duration_ms: int = None,
                              album: str = None, genre: str = None,
                              release_date: str = None, popularity: int = None,
                              explicit: bool = None) -> bool:
        """Add a successful download to the database"""
        try:
            # Check if already exists
            existing = self.is_already_downloaded(song_name, artist_name)
            if existing:
                logger.info(f"Song already exists: {song_name} by {artist_name}")
                return False
            
            # Add to database
            song_id = self.db.add_song(
                title=song_name,
                artist=artist_name,
                file_path=file_path,
                file_size_mb=file_size_mb,
                spotify_id=spotify_id,
                duration_ms=duration_ms,
                album=album,
                genre=genre,
                release_date=release_date,
                popularity=popularity,
                explicit=explicit
            )
            
            logger.info(f"Added song to database: {song_name} by {artist_name} (ID: {song_id})")
            return True
            
        except Exception as e:
            logger.error(f"Failed to add download: {e}")
            return False
    
    def add_failed_download(self, song_name: str, artist_name: str, error_message: str = ''):
        """Add a failed download (log to file for now)"""
        try:
            # For now, just log failed downloads
            # In the future, we could add a failed_downloads table
            logger.warning(f"Failed download: {song_name} by {artist_name} - {error_message}")
            
            # Also write to a simple log file
            with open('failed_downloads.log', 'a', encoding='utf-8') as f:
                f.write(f"{datetime.now().isoformat()}: {song_name} by {artist_name} - {error_message}\n")
            
            return True
            
        except Exception as e:
            logger.error(f"Failed to log failed download: {e}")
            return False
    
    def is_already_downloaded(self, song_name: str, artist_name: str) -> Optional[Dict]:
        """Check if song was already downloaded"""
        try:
            # Search for exact match first
            songs = self.db.search_songs(f"{song_name} {artist_name}")
            
            normalized_song = song_name.lower().strip()
            normalized_artist = artist_name.lower().strip()
            
            for song in songs:
                download_song = song['title'].lower().strip()
                download_artist = song['artist'].lower().strip()
                
                # Exact match
                if normalized_song == download_song and normalized_artist == download_artist:
                    return song
                
                # Fuzzy match - check if main parts match
                if (len(normalized_song) > 10 and len(download_song) > 10 and
                    (normalized_song[:30] in download_song or download_song[:30] in normalized_song)):
                    if (len(normalized_artist) > 5 and len(download_artist) > 5 and
                        (normalized_artist[:20] in download_artist or download_artist[:20] in normalized_artist)):
                        return song
            
            return None
            
        except Exception as e:
            logger.error(f"Error checking if song exists: {e}")
            return None
    
    def get_statistics(self) -> Dict:
        """Get download statistics"""
        try:
            return self.db.get_statistics()
        except Exception as e:
            logger.error(f"Error getting statistics: {e}")
            return {
                'total_songs': 0,
                'total_artists': 0,
                'total_size_mb': 0,
                'total_playlists': 0
            }
    
    def scan_existing_downloads(self, downloads_dir: str = 'downloads') -> int:
        """Scan downloads folder and add all existing files to database"""
        if not os.path.exists(downloads_dir):
            logger.warning(f"Downloads directory {downloads_dir} not found")
            return 0
        
        added_count = 0
        
        try:
            # Walk through all artist folders
            for artist_folder in os.listdir(downloads_dir):
                artist_path = os.path.join(downloads_dir, artist_folder)
                
                if not os.path.isdir(artist_path):
                    continue
                
                # List all files in artist folder
                for file in os.listdir(artist_path):
                    file_path = os.path.join(artist_path, file)
                    
                    if not os.path.isfile(file_path):
                        continue
                    
                    # Only track video and audio files
                    if not (file.endswith('.mp4') or file.endswith('.mp3') or file.endswith('.mkv')):
                        continue
                    
                    # Extract song name from filename (remove extension)
                    song_name = os.path.splitext(file)[0]
                    
                    # Get file size
                    file_size_mb = os.path.getsize(file_path) / (1024 * 1024)
                    
                    # Add to database
                    if self.add_successful_download(song_name, artist_folder, file_path, file_size_mb):
                        added_count += 1
            
            logger.info(f"Scanned downloads folder: {added_count} new files added")
            return added_count
            
        except Exception as e:
            logger.error(f"Error scanning downloads folder: {e}")
            return 0
    
    def export_to_text(self, output_file: str = 'download_report.txt') -> bool:
        """Export download history to a readable text file"""
        try:
            stats = self.get_statistics()
            all_songs = self.db.search_songs("")  # Get all songs
            
            with open(output_file, 'w', encoding='utf-8') as f:
                f.write("=" * 70 + "\n")
                f.write("DOWNLOAD HISTORY REPORT (SQLite Database)\n")
                f.write("=" * 70 + "\n\n")
                
                f.write(f"Total Downloads: {stats['total_songs']}\n")
                f.write(f"Total Artists: {stats['total_artists']}\n")
                f.write(f"Total Size: {stats['total_size_mb']} MB\n")
                f.write(f"Last Updated: {datetime.now().isoformat()}\n")
                f.write("\n" + "=" * 70 + "\n\n")
                
                # Successful downloads
                f.write("SUCCESSFULLY DOWNLOADED SONGS:\n")
                f.write("-" * 70 + "\n\n")
                
                for idx, song in enumerate(all_songs, 1):
                    f.write(f"{idx}. {song['title']} - {song['artist']}\n")
                    f.write(f"   File: {song['file_path']}\n")
                    f.write(f"   Size: {song['file_size_mb']} MB\n")
                    f.write(f"   Downloaded: {song['downloaded_at']}\n")
                    if song.get('spotify_id'):
                        f.write(f"   Spotify ID: {song['spotify_id']}\n")
                    if song.get('album'):
                        f.write(f"   Album: {song['album']}\n")
                    f.write("\n")
                
                # Artists summary
                f.write("\n" + "=" * 70 + "\n\n")
                f.write("ARTISTS SUMMARY:\n")
                f.write("-" * 70 + "\n\n")
                
                artists = self.db.get_all_artists()
                for artist in sorted(artists):
                    artist_songs = self.db.get_songs_by_artist(artist)
                    f.write(f"{artist}: {len(artist_songs)} songs\n")
            
            logger.info(f"Report exported to {output_file}")
            return True
            
        except Exception as e:
            logger.error(f"Error exporting report: {e}")
            return False
    
    def get_random_song(self) -> Optional[Dict]:
        """Get a random song from the database"""
        try:
            return self.db.get_random_song()
        except Exception as e:
            logger.error(f"Error getting random song: {e}")
            return None
    
    def search_songs(self, query: str, limit: int = 50) -> list:
        """Search for songs"""
        try:
            return self.db.search_songs(query, limit)
        except Exception as e:
            logger.error(f"Error searching songs: {e}")
            return []
    
    def get_songs_by_artist(self, artist: str) -> list:
        """Get songs by artist"""
        try:
            return self.db.get_songs_by_artist(artist)
        except Exception as e:
            logger.error(f"Error getting songs by artist: {e}")
            return []
    
    def migrate_from_json(self, json_file: str = 'download_history.json') -> int:
        """Migrate existing JSON data to SQLite"""
        return self.db.migrate_from_json(json_file)

def main():
    """Main function for testing"""
    print("Initializing SQLite Download Tracker...")
    tracker = DownloadTrackerSQLite()
    
    print("\nScanning existing downloads folder...")
    added = tracker.scan_existing_downloads()
    
    stats = tracker.get_statistics()
    print(f"\n[+] Added {added} existing songs to tracker")
    print(f"[+] Total downloads tracked: {stats['total_songs']}")
    print(f"[+] Total artists: {stats['total_artists']}")
    print(f"[+] Total size: {stats['total_size_mb']} MB")
    
    print("\nGenerating text report...")
    if tracker.export_to_text():
        print("[+] Report saved to: download_report.txt")
    
    print("\n" + "=" * 60)
    print("SQLITE TRACKER INITIALIZED!")
    print(f"Database file: music_library.db")
    print(f"Text report saved to: download_report.txt")
    print("=" * 60)

if __name__ == "__main__":
    main()

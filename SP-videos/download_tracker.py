import json
import os
from pathlib import Path
from datetime import datetime

class DownloadTracker:
    """Track downloaded songs, failures, and statistics"""
    
    def __init__(self, tracker_file='download_history.json'):
        self.tracker_file = tracker_file
        self.data = self._load_tracker()
    
    def _load_tracker(self):
        """Load existing tracker or create new one"""
        if os.path.exists(self.tracker_file):
            try:
                with open(self.tracker_file, 'r', encoding='utf-8') as f:
                    return json.load(f)
            except:
                pass
        
        # Default structure
        return {
            'total_downloads': 0,
            'successful_downloads': [],
            'failed_downloads': [],
            'last_updated': None
        }
    
    def _save_tracker(self):
        """Save tracker to file"""
        self.data['last_updated'] = datetime.now().isoformat()
        with open(self.tracker_file, 'w', encoding='utf-8') as f:
            json.dump(self.data, f, indent=2, ensure_ascii=False)
    
    def add_successful_download(self, song_name, artist_name, file_path, file_size_mb):
        """Add a successful download to history"""
        download_entry = {
            'song': song_name,
            'artist': artist_name,
            'file_path': file_path,
            'file_size_mb': round(file_size_mb, 2),
            'downloaded_at': datetime.now().isoformat()
        }
        
        # Check if already exists (avoid duplicates)
        existing = self.is_already_downloaded(song_name, artist_name)
        if not existing:
            self.data['successful_downloads'].append(download_entry)
            self.data['total_downloads'] = len(self.data['successful_downloads'])
            self._save_tracker()
            return True
        return False
    
    def add_failed_download(self, song_name, artist_name, error_message=''):
        """Add a failed download to history"""
        fail_entry = {
            'song': song_name,
            'artist': artist_name,
            'error': error_message,
            'failed_at': datetime.now().isoformat()
        }
        
        # Check if already in failed list
        for fail in self.data['failed_downloads']:
            if fail['song'] == song_name and fail['artist'] == artist_name:
                return False
        
        self.data['failed_downloads'].append(fail_entry)
        self._save_tracker()
        return True
    
    def is_already_downloaded(self, song_name, artist_name):
        """Check if song was already downloaded"""
        normalized_song = song_name.lower().strip()
        normalized_artist = artist_name.lower().strip()
        
        for download in self.data['successful_downloads']:
            download_song = download['song'].lower().strip()
            download_artist = download['artist'].lower().strip()
            
            # Check if song and artist match
            if normalized_song == download_song and normalized_artist == download_artist:
                return download
            
            # Fuzzy match - check if main parts match
            if normalized_song[:30] in download_song or download_song[:30] in normalized_song:
                if normalized_artist[:20] in download_artist or download_artist[:20] in normalized_artist:
                    return download
        
        return None
    
    def get_statistics(self):
        """Get download statistics"""
        return {
            'total_downloads': self.data['total_downloads'],
            'successful_count': len(self.data['successful_downloads']),
            'failed_count': len(self.data['failed_downloads']),
            'last_updated': self.data['last_updated']
        }
    
    def scan_existing_downloads(self, downloads_dir='downloads'):
        """Scan downloads folder and add all existing files to tracker"""
        if not os.path.exists(downloads_dir):
            return 0
        
        added_count = 0
        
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
                if not (file.endswith('.mp4') or file.endswith('.mp3')):
                    continue
                
                # Extract song name from filename (remove extension)
                song_name = os.path.splitext(file)[0]
                
                # Get file size
                file_size_mb = os.path.getsize(file_path) / (1024 * 1024)
                
                # Add to tracker
                if self.add_successful_download(song_name, artist_folder, file_path, file_size_mb):
                    added_count += 1
        
        return added_count
    
    def export_to_text(self, output_file='download_report.txt'):
        """Export download history to a readable text file"""
        with open(output_file, 'w', encoding='utf-8') as f:
            f.write("="*70 + "\n")
            f.write("DOWNLOAD HISTORY REPORT\n")
            f.write("="*70 + "\n\n")
            
            stats = self.get_statistics()
            f.write(f"Total Downloads: {stats['total_downloads']}\n")
            f.write(f"Successful: {stats['successful_count']}\n")
            f.write(f"Failed: {stats['failed_count']}\n")
            f.write(f"Last Updated: {stats['last_updated']}\n")
            f.write("\n" + "="*70 + "\n\n")
            
            # Successful downloads
            f.write("SUCCESSFULLY DOWNLOADED SONGS:\n")
            f.write("-"*70 + "\n\n")
            
            for idx, download in enumerate(self.data['successful_downloads'], 1):
                f.write(f"{idx}. {download['song']} - {download['artist']}\n")
                f.write(f"   File: {download['file_path']}\n")
                f.write(f"   Size: {download['file_size_mb']} MB\n")
                f.write(f"   Downloaded: {download['downloaded_at']}\n\n")
            
            # Failed downloads
            if self.data['failed_downloads']:
                f.write("\n" + "="*70 + "\n\n")
                f.write("FAILED DOWNLOADS:\n")
                f.write("-"*70 + "\n\n")
                
                for idx, fail in enumerate(self.data['failed_downloads'], 1):
                    f.write(f"{idx}. {fail['song']} - {fail['artist']}\n")
                    f.write(f"   Error: {fail.get('error', 'Unknown')}\n")
                    f.write(f"   Failed: {fail['failed_at']}\n\n")

if __name__ == "__main__":
    # Initialize tracker and scan existing downloads
    print("Initializing Download Tracker...")
    tracker = DownloadTracker()
    
    print("\nScanning existing downloads folder...")
    added = tracker.scan_existing_downloads()
    
    stats = tracker.get_statistics()
    print(f"\n[+] Added {added} existing songs to tracker")
    print(f"[+] Total downloads tracked: {stats['total_downloads']}")
    
    print("\nGenerating text report...")
    tracker.export_to_text()
    print("[+] Report saved to: download_report.txt")
    
    print("\n" + "="*60)
    print("TRACKER INITIALIZED!")
    print(f"JSON data saved to: download_history.json")
    print(f"Text report saved to: download_report.txt")
    print("="*60)


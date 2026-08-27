import sqlite3
import json
import os
from pathlib import Path
from datetime import datetime
from typing import List, Dict, Optional, Tuple
import logging

# Set up logging
logging.basicConfig(level=logging.INFO)
logger = logging.getLogger(__name__)

class MusicDatabase:
    """SQLite database for managing music downloads and metadata"""
    
    def __init__(self, db_path='music_library.db'):
        self.db_path = db_path
        self.init_database()
    
    def init_database(self):
        """Initialize database with required tables"""
        with sqlite3.connect(self.db_path) as conn:
            cursor = conn.cursor()
            
            # Create songs table
            cursor.execute('''
                CREATE TABLE IF NOT EXISTS songs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    title TEXT NOT NULL,
                    artist TEXT NOT NULL,
                    file_path TEXT UNIQUE NOT NULL,
                    file_size_mb REAL,
                    downloaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    spotify_id TEXT,
                    duration_ms INTEGER,
                    album TEXT,
                    genre TEXT,
                    release_date TEXT,
                    popularity INTEGER,
                    explicit BOOLEAN,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            ''')
            
            # Create playlists table
            cursor.execute('''
                CREATE TABLE IF NOT EXISTS playlists (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT NOT NULL,
                    spotify_id TEXT,
                    description TEXT,
                    total_tracks INTEGER,
                    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
                )
            ''')
            
            # Create playlist_tracks table (many-to-many relationship)
            cursor.execute('''
                CREATE TABLE IF NOT EXISTS playlist_tracks (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    playlist_id INTEGER,
                    song_id INTEGER,
                    position INTEGER,
                    added_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
                    FOREIGN KEY (playlist_id) REFERENCES playlists (id),
                    FOREIGN KEY (song_id) REFERENCES songs (id),
                    UNIQUE(playlist_id, song_id)
                )
            ''')
            
            # Create indexes for better performance
            cursor.execute('CREATE INDEX IF NOT EXISTS idx_songs_artist ON songs(artist)')
            cursor.execute('CREATE INDEX IF NOT EXISTS idx_songs_title ON songs(title)')
            cursor.execute('CREATE INDEX IF NOT EXISTS idx_songs_spotify_id ON songs(spotify_id)')
            cursor.execute('CREATE INDEX IF NOT EXISTS idx_playlist_tracks_playlist ON playlist_tracks(playlist_id)')
            
            conn.commit()
    
    def migrate_from_json(self, json_file='download_history.json'):
        """Migrate existing JSON data to SQLite"""
        if not os.path.exists(json_file):
            logger.warning(f"JSON file {json_file} not found")
            return 0
        
        try:
            with open(json_file, 'r', encoding='utf-8') as f:
                data = json.load(f)
            
            migrated_count = 0
            
            with sqlite3.connect(self.db_path) as conn:
                cursor = conn.cursor()
                
                for download in data.get('successful_downloads', []):
                    # Check if already exists
                    cursor.execute('SELECT id FROM songs WHERE file_path = ?', (download['file_path'],))
                    if cursor.fetchone():
                        continue
                    
                    # Insert song
                    cursor.execute('''
                        INSERT INTO songs (title, artist, file_path, file_size_mb, downloaded_at)
                        VALUES (?, ?, ?, ?, ?)
                    ''', (
                        download['song'],
                        download['artist'],
                        download['file_path'],
                        download['file_size_mb'],
                        download['downloaded_at']
                    ))
                    migrated_count += 1
                
                conn.commit()
            
            logger.info(f"Migrated {migrated_count} songs from JSON to SQLite")
            return migrated_count
            
        except Exception as e:
            logger.error(f"Error migrating from JSON: {e}")
            return 0
    
    def add_song(self, title: str, artist: str, file_path: str, file_size_mb: float, 
                 spotify_id: str = None, duration_ms: int = None, album: str = None,
                 genre: str = None, release_date: str = None, popularity: int = None,
                 explicit: bool = None) -> int:
        """Add a new song to the database"""
        with sqlite3.connect(self.db_path) as conn:
            cursor = conn.cursor()
            
            # Check if song already exists
            cursor.execute('SELECT id FROM songs WHERE file_path = ?', (file_path,))
            existing = cursor.fetchone()
            if existing:
                return existing[0]
            
            cursor.execute('''
                INSERT INTO songs (title, artist, file_path, file_size_mb, spotify_id,
                                 duration_ms, album, genre, release_date, popularity, explicit)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ''', (title, artist, file_path, file_size_mb, spotify_id, duration_ms,
                  album, genre, release_date, popularity, explicit))
            
            song_id = cursor.lastrowid
            conn.commit()
            return song_id
    
    def get_song_by_path(self, file_path: str) -> Optional[Dict]:
        """Get song by file path"""
        with sqlite3.connect(self.db_path) as conn:
            conn.row_factory = sqlite3.Row
            cursor = conn.cursor()
            
            cursor.execute('SELECT * FROM songs WHERE file_path = ?', (file_path,))
            row = cursor.fetchone()
            return dict(row) if row else None
    
    def search_songs(self, query: str, limit: int = 50) -> List[Dict]:
        """Search songs by title or artist"""
        with sqlite3.connect(self.db_path) as conn:
            conn.row_factory = sqlite3.Row
            cursor = conn.cursor()
            
            search_term = f"%{query}%"
            cursor.execute('''
                SELECT * FROM songs 
                WHERE title LIKE ? OR artist LIKE ?
                ORDER BY popularity DESC, title ASC
                LIMIT ?
            ''', (search_term, search_term, limit))
            
            return [dict(row) for row in cursor.fetchall()]
    
    def get_random_song(self) -> Optional[Dict]:
        """Get a random song from the database"""
        with sqlite3.connect(self.db_path) as conn:
            conn.row_factory = sqlite3.Row
            cursor = conn.cursor()
            
            cursor.execute('SELECT * FROM songs ORDER BY RANDOM() LIMIT 1')
            row = cursor.fetchone()
            return dict(row) if row else None
    
    def get_songs_by_artist(self, artist: str) -> List[Dict]:
        """Get all songs by a specific artist"""
        with sqlite3.connect(self.db_path) as conn:
            conn.row_factory = sqlite3.Row
            cursor = conn.cursor()
            
            cursor.execute('''
                SELECT * FROM songs 
                WHERE artist LIKE ? 
                ORDER BY title ASC
            ''', (f"%{artist}%",))
            
            return [dict(row) for row in cursor.fetchall()]
    
    def get_all_artists(self) -> List[str]:
        """Get list of all unique artists"""
        with sqlite3.connect(self.db_path) as conn:
            cursor = conn.cursor()
            
            cursor.execute('SELECT DISTINCT artist FROM songs ORDER BY artist')
            return [row[0] for row in cursor.fetchall()]
    
    def update_song_file_path(self, song_id: int, new_file_path: str) -> bool:
        """Update the file path for a specific song"""
        with sqlite3.connect(self.db_path) as conn:
            cursor = conn.cursor()
            
            # First, check if the new file path already exists for another song
            cursor.execute('SELECT id FROM songs WHERE file_path = ? AND id != ?', (new_file_path, song_id))
            existing_song = cursor.fetchone()
            
            if existing_song:
                # If another song already has this path, use a unique suffix
                new_file_path = new_file_path.replace('.mp4', f'_duplicate_{existing_song[0]}.mp4')
            
            # Now update the current song
            cursor.execute('''
                UPDATE songs 
                SET file_path = ?, updated_at = CURRENT_TIMESTAMP 
                WHERE id = ?
            ''', (new_file_path, song_id))
            
            return cursor.rowcount > 0
    
    def get_all_songs(self) -> List[Dict]:
        """Get all songs from the database"""
        with sqlite3.connect(self.db_path) as conn:
            conn.row_factory = sqlite3.Row
            cursor = conn.cursor()
            
            cursor.execute('SELECT * FROM songs ORDER BY artist, title')
            return [dict(row) for row in cursor.fetchall()]
    
    def get_statistics(self) -> Dict:
        """Get database statistics"""
        with sqlite3.connect(self.db_path) as conn:
            cursor = conn.cursor()
            
            cursor.execute('SELECT COUNT(*) FROM songs')
            total_songs = cursor.fetchone()[0]
            
            cursor.execute('SELECT COUNT(DISTINCT artist) FROM songs')
            total_artists = cursor.fetchone()[0]
            
            cursor.execute('SELECT SUM(file_size_mb) FROM songs')
            total_size = cursor.fetchone()[0] or 0
            
            cursor.execute('SELECT COUNT(*) FROM playlists')
            total_playlists = cursor.fetchone()[0]
            
            return {
                'total_songs': total_songs,
                'total_artists': total_artists,
                'total_size_mb': round(total_size, 2),
                'total_playlists': total_playlists
            }
    
    def add_playlist(self, name: str, spotify_id: str = None, description: str = None, 
                    total_tracks: int = None) -> int:
        """Add a new playlist"""
        with sqlite3.connect(self.db_path) as conn:
            cursor = conn.cursor()
            
            cursor.execute('''
                INSERT INTO playlists (name, spotify_id, description, total_tracks)
                VALUES (?, ?, ?, ?)
            ''', (name, spotify_id, description, total_tracks))
            
            playlist_id = cursor.lastrowid
            conn.commit()
            return playlist_id
    
    def add_track_to_playlist(self, playlist_id: int, song_id: int, position: int = None):
        """Add a track to a playlist"""
        with sqlite3.connect(self.db_path) as conn:
            cursor = conn.cursor()
            
            if position is None:
                cursor.execute('SELECT COUNT(*) FROM playlist_tracks WHERE playlist_id = ?', (playlist_id,))
                position = cursor.fetchone()[0] + 1
            
            cursor.execute('''
                INSERT OR REPLACE INTO playlist_tracks (playlist_id, song_id, position)
                VALUES (?, ?, ?)
            ''', (playlist_id, song_id, position))
            
            conn.commit()
    
    def get_playlist_tracks(self, playlist_id: int, include_missing: bool = True) -> List[Dict]:
        """Get tracks in a playlist with download status"""
        with sqlite3.connect(self.db_path) as conn:
            conn.row_factory = sqlite3.Row
            cursor = conn.cursor()
            
            if include_missing:
                # Include all tracks, even if not downloaded
                cursor.execute('''
                    SELECT pt.*, s.*, 
                           CASE WHEN s.id IS NOT NULL THEN 1 ELSE 0 END as is_downloaded
                    FROM playlist_tracks pt
                    LEFT JOIN songs s ON pt.song_id = s.id
                    WHERE pt.playlist_id = ?
                    ORDER BY pt.position
                ''', (playlist_id,))
            else:
                # Only downloaded tracks
                cursor.execute('''
                    SELECT pt.*, s.*, 1 as is_downloaded
                    FROM playlist_tracks pt
                    JOIN songs s ON pt.song_id = s.id
                    WHERE pt.playlist_id = ?
                    ORDER BY pt.position
                ''', (playlist_id,))
            
            return [dict(row) for row in cursor.fetchall()]
    
    def get_all_playlists(self) -> List[Dict]:
        """Get all playlists"""
        with sqlite3.connect(self.db_path) as conn:
            conn.row_factory = sqlite3.Row
            cursor = conn.cursor()
            
            cursor.execute('SELECT * FROM playlists ORDER BY name')
            return [dict(row) for row in cursor.fetchall()]
    
    def update_song_spotify_data(self, song_id: int, spotify_id: str = None, 
                                duration_ms: int = None, album: str = None,
                                genre: str = None, release_date: str = None, 
                                popularity: int = None, explicit: bool = None):
        """Update song with Spotify metadata"""
        with sqlite3.connect(self.db_path) as conn:
            cursor = conn.cursor()
            
            updates = []
            values = []
            
            if spotify_id:
                updates.append('spotify_id = ?')
                values.append(spotify_id)
            if duration_ms:
                updates.append('duration_ms = ?')
                values.append(duration_ms)
            if album:
                updates.append('album = ?')
                values.append(album)
            if genre:
                updates.append('genre = ?')
                values.append(genre)
            if release_date:
                updates.append('release_date = ?')
                values.append(release_date)
            if popularity:
                updates.append('popularity = ?')
                values.append(popularity)
            if explicit is not None:
                updates.append('explicit = ?')
                values.append(explicit)
            
            if updates:
                updates.append('updated_at = CURRENT_TIMESTAMP')
                values.append(song_id)
                
                query = f'UPDATE songs SET {", ".join(updates)} WHERE id = ?'
                cursor.execute(query, values)
                conn.commit()

if __name__ == "__main__":
    # Initialize database and migrate from JSON
    print("Initializing Music Database...")
    db = MusicDatabase()
    
    print("Migrating existing downloads from JSON...")
    migrated = db.migrate_from_json()
    
    stats = db.get_statistics()
    print(f"\nDatabase initialized!")
    print(f"Total songs: {stats['total_songs']}")
    print(f"Total artists: {stats['total_artists']}")
    print(f"Total size: {stats['total_size_mb']} MB")
    print(f"Database file: music_library.db")

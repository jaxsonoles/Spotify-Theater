import yt_dlp
import os
import sys

# Fix Unicode encoding for Windows console
if sys.platform == 'win32':
    sys.stdout.reconfigure(encoding='utf-8')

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

def download_video(url, download_type='video'):
    """Download YouTube video or audio in best quality with retry logic"""
    
    # Create downloads folder
    downloads_dir = "downloads"
    os.makedirs(downloads_dir, exist_ok=True)
    
    # Define format preferences - simplified to work with all YouTube restrictions
    if download_type == 'audio':
        format_options = [
            'bestaudio/best',
        ]
    else:
        format_options = [
            'bestvideo+bestaudio/best',  # Best video + audio, let yt-dlp choose best method
        ]
    
    max_retries = 3
    success = False
    
    print(f"\nDownloading {'audio' if download_type == 'audio' else 'video'}...")
    print("="*60)
    print("Using enhanced error handling with retry logic...")
    print("="*60 + "\n")
    
    # Try each format option
    for format_idx, format_str in enumerate(format_options):
        if success:
            break
            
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
                        'outtmpl': os.path.join(downloads_dir, '%(title)s.%(ext)s'),
                        'quiet': False,
                        'no_warnings': False,
                        'ignoreerrors': False,
                        'socket_timeout': 30,
                        'retries': 10,
                        'fragment_retries': 10,
                        'file_access_retries': 5,
                        'extractor_retries': 3,
                        'nocheckcertificate': True,
                        'prefer_ffmpeg': True,
                        'keepvideo': False,
                        'noplaylist': True,
                    }
                else:
                    ydl_opts = {
                        'format': format_str,
                        'merge_output_format': 'mp4',
                        'outtmpl': os.path.join(downloads_dir, '%(title)s.%(ext)s'),
                        'quiet': False,
                        'no_warnings': False,
                        'ignoreerrors': False,
                        'socket_timeout': 30,
                        'retries': 10,
                        'fragment_retries': 10,
                        'file_access_retries': 5,
                        'extractor_retries': 3,
                        'nocheckcertificate': True,
                        'prefer_ffmpeg': True,
                        'noplaylist': True,
                    }
                
                with yt_dlp.YoutubeDL(ydl_opts) as ydl:
                    # Download the video
                    info = ydl.extract_info(url, download=True)
                    
                    if info:
                        # Determine expected filename
                        if download_type == 'audio':
                            expected_file = os.path.join(downloads_dir, f"{info['title']}.mp3")
                        else:
                            expected_file = os.path.join(downloads_dir, f"{info['title']}.mp4")
                        
                        # Validate the downloaded file
                        if os.path.exists(expected_file) and os.path.getsize(expected_file) > 1024:  # At least 1KB
                            file_size = os.path.getsize(expected_file) / (1024 * 1024)  # Convert to MB
                            print("\n" + "="*60)
                            print("DOWNLOAD COMPLETE!")
                            print(f"Title: {info['title']}")
                            print(f"Size: {file_size:.1f} MB")
                            print(f"Saved to: {downloads_dir}/")
                            print("="*60)
                            success = True
                            break
                        else:
                            # Clean up empty or tiny files
                            if os.path.exists(expected_file):
                                os.remove(expected_file)
                            
                            if retry < max_retries - 1:
                                print(f"\n! Empty file detected. Retry {retry + 1}/{max_retries}...")
                                continue
                            
            except Exception as e:
                error_msg = str(e)
                
                # If it's the last retry with this format, try next format
                if retry == max_retries - 1:
                    if format_idx < len(format_options) - 1:
                        print(f"\n! Failed with current format. Trying fallback format {format_idx + 2}/{len(format_options)}...\n")
                    break
                else:
                    print(f"\n! Error occurred. Retry {retry + 1}/{max_retries}...")
                    print(f"  Error: {error_msg[:100]}\n")
                    continue
            finally:
                # Clean up temp files after each attempt
                cleanup_temp_files(downloads_dir)
    
    if not success:
        print("\n" + "="*60)
        print("DOWNLOAD FAILED")
        print("All retry attempts exhausted.")
        print("The video may be unavailable, region-locked, or have other restrictions.")
        print("="*60)

def main():
    print("="*60)
    print("YOUTUBE DOWNLOADER - BEST QUALITY")
    print("="*60)
    
    # Get URL from user
    print("\nPaste the YouTube URL:")
    url = input("> ").strip()
    
    if not url:
        print("\nNo URL provided. Exiting.")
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
    
    # Download
    download_video(url, download_type)

if __name__ == "__main__":
    main()


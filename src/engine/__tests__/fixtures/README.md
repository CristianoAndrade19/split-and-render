`tone-1080p60.mp4` is an authored synthetic fixture: 0.5 s of blue video at
1920x1080/60 fps and stereo sine tones (440 Hz left, 880 Hz right), encoded as
H.264 Baseline and AAC-LC/48 kHz. It contains no user media.

Generated with FFmpeg:

```sh
ffmpeg -f lavfi -i color=c=blue:s=1920x1080:r=60:d=0.5 -f lavfi -i 'aevalsrc=0.2*sin(2*PI*440*t)|0.2*sin(2*PI*880*t):s=48000:d=0.5' -t 0.5 -c:v libx264 -profile:v baseline -level:v 5.0 -pix_fmt yuv420p -bf 0 -g 120 -c:a aac -b:a 192k -movflags +faststart tone-1080p60.mp4
```

The integration test uses its real packets in place of native codec callbacks.
Production audio preparation, packet normalization, MP4 muxing and Blob output
run normally. Set `EXPORT_AUDIO_ARTIFACTS` to a local directory to save the four
resulting files for independent probing/decoding. FFmpeg is not required in CI.

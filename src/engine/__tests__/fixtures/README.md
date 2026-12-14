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

`motion-60fps.mp4` and `motion-60fps-bframes.mp4` contain one second of FFmpeg's
synthetic test pattern at 160x90/60 fps, without audio. The first uses independent
H.264 Baseline frames; the second uses High profile with B-frames.

```sh
ffmpeg -f lavfi -i 'testsrc2=size=160x90:rate=60:duration=1' -an -c:v libx264 -profile:v baseline -pix_fmt yuv420p -g 1 -bf 0 -crf 18 -movflags +faststart motion-60fps.mp4
ffmpeg -f lavfi -i 'testsrc2=size=160x90:rate=60:duration=1' -an -c:v libx264 -profile:v high -pix_fmt yuv420p -g 60 -bf 3 -crf 18 -movflags +faststart motion-60fps-bframes.mp4
```

The 60 fps integration test runs the real demuxer, frame stepper, exporter, muxer
and output verification. Native decoder/encoder callbacks and the renderer are
substituted: the encoder returns the fixture packet corresponding to the frame
selected by the stepper. This tests source-frame routing, not native codec/GPU
performance. Set `EXPORT_VIDEO_ARTIFACTS` to save seven outputs. `ffprobe` must
report 60/1 and 60 frames in one second; `ffmpeg -i FILE -f framemd5 -` must yield
the original's 60 distinct decoded-frame hashes in order (reversed in the
reverse scenario). Output pixels match because the test copies encoded packets;
normal app export re-encodes the rendered image and is not lossless.

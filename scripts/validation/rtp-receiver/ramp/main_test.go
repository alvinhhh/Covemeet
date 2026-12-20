package main

import (
	"bytes"
	"context"
	"encoding/binary"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/pion/rtcp"
	"github.com/pion/rtp"
)

func TestSFUReceiverReportSelectionAndRollover(t *testing.T) {
	l := &looper{}
	rr := func(sender, source, seq, lost uint32) *rtcp.ReceiverReport {
		return &rtcp.ReceiverReport{SSRC: sender, Reports: []rtcp.ReceptionReport{{SSRC: source, LastSequenceNumber: seq, TotalLost: lost}}}
	}
	l.observeReport(rr(7, 99, 10, 0), 42, 1)
	if l.reportSnapshot() != nil {
		t.Fatal("foreign stream retained")
	}
	l.observeReport(rr(7, 42, 0xfffffff0, 0xffffff), 42, 10)
	first := l.reportSnapshot()
	if first == nil || first.CumulativeLost != -1 {
		t.Fatal("signed loss missing")
	}
	l.observeReport(rr(7, 42, 0x10, 2), 42, 20)
	second := l.reportSnapshot()
	if second.Epoch != first.Epoch || second.HighestSequence != 0x10 {
		t.Fatal("rollover rejected")
	}
	for _, seq := range []uint32{0x10, 0xf, 0xfffffff0} {
		l.observeReport(rr(7, 42, seq, 9), 42, 30)
	}
	if *l.reportSnapshot() != *second {
		t.Fatal("stale report replaced progress")
	}
	multiple := rr(7, 42, 0x20, 3)
	multiple.Reports = append(multiple.Reports, multiple.Reports[0])
	l.observeReport(multiple, 42, 30)
	if *l.reportSnapshot() != *second {
		t.Fatal("ambiguous report retained")
	}
	l.observeReport(rr(8, 42, 0x30, 3), 42, 40)
	if l.reportSnapshot().Epoch == second.Epoch {
		t.Fatal("reporter change lacked new epoch")
	}
	l.observeReport(rr(8, 43, 5, 0), 43, 50)
	if l.reportSnapshot().Epoch != second.Epoch+2 {
		t.Fatal("local stream change lacked new epoch")
	}
}

func TestWorkerLifetimeIncludesShutdown(t *testing.T) {
	for profile, budget := range map[string]time.Duration{
		"turn-tls": 80 * time.Second,
		"meeting":  580 * time.Second,
		"webinar":  20 * time.Minute,
	} {
		grace := workerLifetime(profile) - budget
		if grace < 10*time.Second || grace > 30*time.Second {
			t.Fatalf("%s worker shutdown grace: %v", profile, grace)
		}
	}
	if workerLifetime("unknown") != 0 {
		t.Fatal("unrecognized profile allowed")
	}
}

// Deterministic container/parser fixtures. No device, encoder or network is used.
func videoFixture(frames int) []byte {
	data := make([]byte, 32)
	copy(data, "DKIF")
	binary.LittleEndian.PutUint16(data[6:8], 32)
	copy(data[8:12], "VP80")
	binary.LittleEndian.PutUint16(data[12:14], 320)
	binary.LittleEndian.PutUint16(data[14:16], 180)
	binary.LittleEndian.PutUint32(data[16:20], 15)
	binary.LittleEndian.PutUint32(data[20:24], 1)
	binary.LittleEndian.PutUint32(data[24:28], uint32(frames))
	frame := []byte{0x10, 0, 0, 0x9d, 1, 0x2a, 0x40, 1, 0xb4, 0}
	for i := 0; i < frames; i++ {
		header := make([]byte, 12)
		binary.LittleEndian.PutUint32(header, uint32(len(frame)))
		binary.LittleEndian.PutUint64(header[4:], uint64(i))
		data = append(data, header...)
		data = append(data, frame...)
	}
	return data
}
func oggPage(payload []byte, sequence uint32, flags byte, granule uint64) []byte {
	page := make([]byte, 28+len(payload))
	copy(page, "OggS")
	page[5] = flags
	binary.LittleEndian.PutUint64(page[6:], granule)
	binary.LittleEndian.PutUint32(page[14:], 1)
	binary.LittleEndian.PutUint32(page[18:], sequence)
	page[26] = 1
	page[27] = byte(len(payload))
	copy(page[28:], payload)
	var crc uint32
	for _, b := range page {
		crc ^= uint32(b) << 24
		for bit := 0; bit < 8; bit++ {
			if crc&0x80000000 != 0 {
				crc = crc<<1 ^ 0x04c11db7
			} else {
				crc <<= 1
			}
		}
	}
	binary.LittleEndian.PutUint32(page[22:], crc)
	return page
}
func audioFixture(packets int, payload []byte) []byte {
	head := make([]byte, 19)
	copy(head, "OpusHead")
	head[8] = 1
	head[9] = 1
	binary.LittleEndian.PutUint32(head[12:], 48000)
	tags := make([]byte, 16)
	copy(tags, "OpusTags")
	data := append(oggPage(head, 0, 2, 0), oggPage(tags, 1, 0, 0)...)
	for i := 0; i < packets; i++ {
		flags := byte(0)
		if i == packets-1 {
			flags = 4
		}
		data = append(data, oggPage(payload, uint32(i+2), flags, uint64((i+1)*960))...)
	}
	return data
}
func writeFixtures(t *testing.T, video, audio []byte) (string, string) {
	t.Helper()
	directory := t.TempDir()
	v, a := filepath.Join(directory, "video.ivf"), filepath.Join(directory, "audio.ogg")
	if err := os.WriteFile(v, video, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(a, audio, 0600); err != nil {
		t.Fatal(err)
	}
	return v, a
}
func TestDeterministicSyntheticContainers(t *testing.T) {
	v, a := writeFixtures(t, videoFixture(60), audioFixture(200, []byte{0xf8, 0xff, 0xfe}))
	video, audio, err := loadSamples(v, a)
	if err != nil {
		t.Fatal(err)
	}
	if len(video) != 60 || len(audio) != 200 {
		t.Fatalf("video=%d audio=%d", len(video), len(audio))
	}
	for _, sample := range video {
		if len(sample.Data) == 0 || sample.Duration != time.Second/15 {
			t.Fatal("invalid video sample")
		}
	}
	for _, sample := range audio {
		if len(sample.Data) == 0 || sample.Duration != 20*time.Millisecond {
			t.Fatal("invalid audio sample")
		}
	}
	loop := &looper{samples: video}
	for i := 0; i < 65; i++ {
		sample, err := loop.NextSample(t.Context())
		if err != nil || !bytes.Equal(sample.Data, video[i%60].Data) {
			t.Fatal("loop progress")
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := loop.NextSample(ctx); err == nil || loop.provided.Load() != 65 {
		t.Fatal("provider count must include wraps and exclude cancelled requests")
	}
}
func TestOpusDeliveryAtMeasurementBoundary(t *testing.T) {
	for _, tc := range []struct {
		name                  string
		firstMissing, missing int
	}{
		{"single loss near end", 650, 1},
		{"sustained loss below gate", 600, 79},
		{"no loss across sequence wrap", 0, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := counters{Kind: "audio"}
			builder := sampleBuffer(s.Kind, 48000)
			push := func(i int) {
				builder.Push(&rtp.Packet{
					Header:  rtp.Header{SequenceNumber: uint16(65000 + i), Timestamp: uint32(i * 960)},
					Payload: []byte{0xf8, 0xff, 0xfe},
				})
				for packets := builder.PopPackets(); len(packets) > 0; packets = builder.PopPackets() {
					s.add(packets)
				}
			}
			for i := 0; i < 750; i++ {
				if i < tc.firstMissing || i >= tc.firstMissing+tc.missing {
					push(i)
				}
			}
			want := uint64(750 - tc.missing)
			if s.Samples != want || s.Packets != want || s.UnusablePacketGaps != uint64(tc.missing) {
				t.Fatalf("got %d samples, %d packets and %d gaps", s.Samples, s.Packets, s.UnusablePacketGaps)
			}
		})
	}
}

func TestVideoRequiresContiguousFragmentsAcrossWrap(t *testing.T) {
	s := counters{Kind: "video"}
	fragment := func(seq uint16) *rtp.Packet {
		return &rtp.Packet{Header: rtp.Header{SequenceNumber: seq}, Payload: []byte{1}}
	}
	s.add(nil)
	s.add([]*rtp.Packet{fragment(65535), fragment(0)})
	s.add([]*rtp.Packet{fragment(1), fragment(3)})
	s.add([]*rtp.Packet{fragment(4)})
	if s.Samples != 2 || s.Packets != 3 || s.Bytes != 3 || s.UnusablePacketGaps != 3 {
		t.Fatal("fragmented frame accounting is incorrect")
	}
}

func TestOpusIgnoresLateDuplicateAndInvalidSamples(t *testing.T) {
	s := counters{Kind: "audio"}
	add := func(seq uint16, payload ...byte) {
		s.add([]*rtp.Packet{{Header: rtp.Header{SequenceNumber: seq}, Payload: payload}})
	}
	add(12, 0xf8, 0xff, 0xfe)
	add(12, 0xf8, 0xff, 0xfe)
	add(11, 0xf8, 0xff, 0xfe)
	add(13)
	add(14, 0xf0, 0xff, 0xfe) // 10 ms
	add(15, 0xf8, 0xff, 0xfe)
	if s.Samples != 2 || s.Packets != 2 || s.Bytes != 6 || s.UnusablePacketGaps != 2 {
		t.Fatal("audio counters credit late, duplicate or invalid data")
	}
}

func TestMalformedVideoIsRejectedBeforeAllocation(t *testing.T) {
	for _, modify := range []func([]byte){func(v []byte) { copy(v[8:12], "H264") }, func(v []byte) { v[12] = 0 }, func(v []byte) { binary.LittleEndian.PutUint32(v[16:20], 0) }, func(v []byte) { binary.LittleEndian.PutUint32(v[32:36], 0xffffffff) }, func(v []byte) { v[44] = 1 }, func(v []byte) { binary.LittleEndian.PutUint64(v[36:44], 99) }} {
		data := videoFixture(60)
		modify(data)
		if _, err := parseVideo(data); err == nil {
			t.Fatal("malformed video accepted")
		}
	}
	for _, data := range [][]byte{nil, videoFixture(29), videoFixture(121), videoFixture(60)[:45]} {
		if _, err := parseVideo(data); err == nil {
			t.Fatal("invalid frame count or truncation accepted")
		}
	}
}
func TestMalformedOrUnboundedAudioAndFilesAreRejected(t *testing.T) {
	for _, audio := range [][]byte{nil, audioFixture(49, []byte{0xf8, 0xff, 0xfe}), audioFixture(801, []byte{0xf8, 0xff, 0xfe}), audioFixture(60, []byte{0, 0})} {
		v, a := writeFixtures(t, videoFixture(60), audio)
		if _, _, err := loadSamples(v, a); err == nil {
			t.Fatal("invalid audio accepted")
		}
	}
	v, a := writeFixtures(t, videoFixture(60), audioFixture(60, []byte{0xf8, 0xff, 0xfe}))
	file, err := os.OpenFile(v, os.O_WRONLY, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if err = file.Truncate(maxFixtureBytes + 1); err != nil {
		t.Fatal(err)
	}
	file.Close()
	if _, _, err = loadSamples(v, a); err == nil {
		t.Fatal("oversized file accepted")
	}
}
func TestLoopbackOnlyJoinAndProfileBounds(t *testing.T) {
	good := command{ID: 2, URL: "ws://127.0.0.1:41001", Token: "temporary-token"}
	if !validJoin(good, "turn-tls") {
		t.Fatal("owned loopback relay rejected")
	}
	if validJoin(good, "unknown") {
		t.Fatal("unknown profile accepted")
	}
	for _, address := range []string{"wss://public.example", "ws://livekit:7880", "ws://127.0.0.1:0", "ws://127.0.0.1:65536", "ws://127.0.0.1:4100/rtc", "ws://user:secret@127.0.0.1:4100", "ws://127.0.0.1:4100?token=secret", "ws://localhost:4100"} {
		bad := good
		bad.URL = address
		if validJoin(bad, "webinar") {
			t.Fatal("nonfixture URL accepted")
		}
	}
	for _, profile := range []struct {
		name    string
		invalid int
	}{{"turn-tls", 3}, {"meeting", 100}, {"webinar", 1001}} {
		bad := good
		bad.ID = profile.invalid
		if validJoin(bad, profile.name) {
			t.Fatal("unbounded peer index")
		}
	}
	bad := good
	bad.Token = strings.Repeat("x", 8193)
	if validJoin(bad, "webinar") {
		t.Fatal("oversized token")
	}
}
func TestCommandInputRejectsUnknownTrailingAndSecretFields(t *testing.T) {
	if _, err := decodeCommand([]byte(`{"type":"drain","id":2013}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := decodeCommand([]byte(`{"type":"expect-end","id":2012}`)); err != nil {
		t.Fatal(err)
	}
	for _, input := range []string{`{"type":"expect-end","id":1,"token":"x"}`, `{"type":"expect-end","id":0}`, `{"type":"expect-end","id":1,"publisher":true}`} {
		if _, err := decodeCommand([]byte(input)); err == nil {
			t.Fatal("invalid end command accepted")
		}
	}
	for _, input := range []string{`{"type":"drain","id":1,"url":"http://example.test"}`, `{"type":"snapshot","id":1,"secret":"value"}`, `{"type":"snapshot","id":1} {}`, `{"type":"snapshot","id":1,"token":"value"}`, `{"type":"stop","id":0}`, `{"type":"unknown","id":1}`} {
		if _, err := decodeCommand([]byte(input)); err == nil {
			t.Fatal("invalid command accepted")
		}
	}
	if _, err := decodeCommand([]byte(`{"type":"snapshot","id":2001}`)); err != nil {
		t.Fatal(err)
	}
	value, err := processResource(time.Now().Add(-time.Second))
	if err != nil || value["cpuMicros"].(int64) < 0 || value["wallMicros"].(int64) < 900000 {
		t.Fatal("invalid CPU process counters")
	}
}

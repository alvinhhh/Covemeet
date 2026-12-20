// Synthetic RTP clients for isolated media validation. Tokens arrive through stdin.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/x509"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/livekit/protocol/livekit"
	protoLogger "github.com/livekit/protocol/logger"
	lksdk "github.com/livekit/server-sdk-go/v2"
	"github.com/livekit/server-sdk-go/v2/pkg/oggreader"
	"github.com/livekit/server-sdk-go/v2/pkg/samplebuilder"
	"github.com/pion/rtcp"
	"github.com/pion/rtp"
	"github.com/pion/rtp/codecs"
	"github.com/pion/webrtc/v4"
	"github.com/pion/webrtc/v4/pkg/media"
)

type command struct {
	Type      string `json:"type"`
	ID        int    `json:"id"`
	URL       string `json:"url,omitempty"`
	Token     string `json:"token,omitempty"`
	Publisher bool   `json:"publisher,omitempty"`
}
type counters struct {
	Source             string `json:"source"`
	Kind               string `json:"kind"`
	Packets            uint64 `json:"packets"`
	Bytes              uint64 `json:"bytes"`
	Samples            uint64 `json:"samples"`
	UnusablePacketGaps uint64 `json:"unusablePacketGaps"`
	DTLSConnected      bool   `json:"dtlsConnected"`
	LocalCandidateType string `json:"localCandidateType"`
	CandidateProtocol  string `json:"candidateProtocol"`
	last               uint16
	started            bool
	publication        *lksdk.RemoteTrackPublication
}
type peer struct {
	id        int
	room      *lksdk.Room
	publisher bool
	mu        sync.Mutex
	streams   map[string]*counters
	providers map[string]*looper
	received  atomic.Uint64
}
type looper struct {
	lksdk.BaseSampleProvider
	samples                    []media.Sample
	provided                   atomic.Uint64
	reportMu                   sync.Mutex
	report                     *receiverReport
	reportSource, reportSender uint32
	reportEpoch                uint64
}

type receiverReport struct {
	Epoch           uint64 `json:"epoch"`
	SampledMicros   int64  `json:"sampledMicros"`
	HighestSequence uint32 `json:"highestSequence"`
	CumulativeLost  int32  `json:"cumulativeLost"`
}

// Keep only the report block for this local stream. SSRCs stay internal.
func (l *looper) observeReport(packet rtcp.Packet, source uint32, sampledMicros int64) {
	rr, ok := packet.(*rtcp.ReceiverReport)
	if !ok || source == 0 || sampledMicros < 0 {
		return
	}
	var match *rtcp.ReceptionReport
	for i := range rr.Reports {
		if rr.Reports[i].SSRC == source {
			if match != nil {
				return
			}
			match = &rr.Reports[i]
		}
	}
	if match == nil {
		return
	}
	l.reportMu.Lock()
	defer l.reportMu.Unlock()
	if l.report == nil || l.reportSource != source || l.reportSender != rr.SSRC {
		l.reportEpoch++
	} else {
		advance := match.LastSequenceNumber - l.report.HighestSequence
		if sampledMicros <= l.report.SampledMicros || advance == 0 || advance >= 1<<31 {
			return
		}
	}
	// RFC 3550 encodes cumulative loss as a signed 24-bit integer.
	lost := int32(match.TotalLost & 0xffffff)
	if lost&0x800000 != 0 {
		lost -= 1 << 24
	}
	l.reportSource, l.reportSender = source, rr.SSRC
	l.report = &receiverReport{l.reportEpoch, sampledMicros, match.LastSequenceNumber, lost}
}

func (l *looper) reportSnapshot() *receiverReport {
	l.reportMu.Lock()
	defer l.reportMu.Unlock()
	if l.report == nil {
		return nil
	}
	copy := *l.report
	return &copy
}

func (l *looper) NextSample(ctx context.Context) (media.Sample, error) {
	if ctx.Err() != nil {
		return media.Sample{}, ctx.Err()
	}
	// Count samples requested by the SDK, independently of downstream delivery.
	index := l.provided.Add(1) - 1
	return l.samples[index%uint64(len(l.samples))], nil
}

const maxFixtureBytes = 4 << 20

func fixtureBytes(path string) ([]byte, error) {
	info, err := os.Lstat(path)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() || info.Size() < 1 || info.Size() > maxFixtureBytes {
		return nil, errors.New("invalid fixture size")
	}
	return os.ReadFile(path)
}
func parseVideo(data []byte) ([]media.Sample, error) {
	if len(data) < 32 || string(data[:4]) != "DKIF" || binary.LittleEndian.Uint16(data[4:6]) != 0 || binary.LittleEndian.Uint16(data[6:8]) != 32 || string(data[8:12]) != "VP80" || binary.LittleEndian.Uint16(data[12:14]) != 320 || binary.LittleEndian.Uint16(data[14:16]) != 180 || binary.LittleEndian.Uint32(data[16:20]) != 15 || binary.LittleEndian.Uint32(data[20:24]) != 1 {
		return nil, errors.New("invalid synthetic video header")
	}
	var samples []media.Sample
	for offset := 32; offset < len(data); {
		if len(data)-offset < 12 || len(samples) >= 120 {
			return nil, errors.New("invalid synthetic video frames")
		}
		size := int(binary.LittleEndian.Uint32(data[offset : offset+4]))
		stamp := binary.LittleEndian.Uint64(data[offset+4 : offset+12])
		offset += 12
		if size < 1 || size > 256<<10 || size > len(data)-offset || stamp != uint64(len(samples)) {
			return nil, errors.New("invalid synthetic video frame")
		}
		frame := data[offset : offset+size]
		offset += size
		if len(samples) == 0 && (len(frame) < 10 || frame[0]&1 != 0 || !bytes.Equal(frame[3:6], []byte{0x9d, 0x01, 0x2a}) || binary.LittleEndian.Uint16(frame[6:8])&0x3fff != 320 || binary.LittleEndian.Uint16(frame[8:10])&0x3fff != 180) {
			return nil, errors.New("invalid synthetic keyframe")
		}
		samples = append(samples, media.Sample{Data: frame, Duration: time.Second / 15})
	}
	if len(samples) < 30 || binary.LittleEndian.Uint32(data[24:28]) != uint32(len(samples)) {
		return nil, errors.New("insufficient synthetic video samples")
	}
	return samples, nil
}
func loadSamples(videoPath, audioPath string) ([]media.Sample, []media.Sample, error) {
	data, err := fixtureBytes(videoPath)
	if err != nil {
		return nil, nil, err
	}
	video, err := parseVideo(data)
	if err != nil {
		return nil, nil, err
	}
	data, err = fixtureBytes(audioPath)
	if err != nil {
		return nil, nil, err
	}
	ogg, _, err := oggreader.NewOggReader(bytes.NewReader(data))
	if err != nil {
		return nil, nil, err
	}
	var audio []media.Sample
	for {
		packet, err := ogg.ReadPacket()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, nil, err
		}
		duration, err := oggreader.ParsePacketDuration(packet)
		if err != nil {
			return nil, nil, err
		}
		if duration != 20*time.Millisecond || len(audio) >= 800 {
			return nil, nil, errors.New("invalid synthetic audio duration")
		}
		audio = append(audio, media.Sample{Data: packet, Duration: duration})
	}
	if len(audio) < 50 {
		return nil, nil, errors.New("insufficient synthetic audio samples")
	}
	return video, audio, nil
}
func validJoin(c command, profile string) bool {
	if profile != "meeting" && profile != "webinar" && profile != "turn-tls" {
		return false
	}
	u, err := url.Parse(c.URL)
	if err != nil {
		return false
	}
	port, err := strconv.Atoi(u.Port())
	limit := 1001
	if profile == "meeting" {
		limit = 100
	}
	if profile == "turn-tls" {
		limit = 3
	}
	return err == nil && port > 0 && port <= 65535 && len(c.URL) <= 256 && u.Scheme == "ws" && u.Hostname() == "127.0.0.1" && u.User == nil && u.Path == "" && u.RawQuery == "" && u.Fragment == "" && c.ID >= 0 && c.ID < limit && len(c.Token) > 0 && len(c.Token) <= 8192
}
func decodeCommand(data []byte) (command, error) {
	var c command
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if d.Decode(&c) != nil || d.Decode(new(any)) != io.EOF {
		return c, errors.New("invalid command")
	}
	if c.Type != "join" && (c.Type != "snapshot" && c.Type != "expect-end" && c.Type != "drain" && c.Type != "stop" || c.ID < 1 || c.ID > 1000000 || c.URL != "" || c.Token != "" || c.Publisher) {
		return c, errors.New("invalid command fields")
	}
	return c, nil
}
func transport(s *counters) {
	s.DTLSConnected = false
	s.LocalCandidateType = ""
	s.CandidateProtocol = ""
	if s.publication == nil {
		return
	}
	receiver := s.publication.Receiver()
	if receiver == nil {
		return
	}
	dtls := receiver.Transport()
	if dtls == nil || dtls.State() != webrtc.DTLSTransportStateConnected || len(dtls.GetRemoteCertificate()) == 0 || dtls.ICETransport() == nil {
		return
	}
	pair, err := dtls.ICETransport().GetSelectedCandidatePair()
	if err != nil || pair == nil || pair.Local == nil {
		return
	}
	s.DTLSConnected = true
	s.LocalCandidateType = pair.Local.Typ.String()
	s.CandidateProtocol = pair.Local.Protocol.String()
}
func processResource(start time.Time) (map[string]any, error) {
	var usage syscall.Rusage
	if err := syscall.Getrusage(syscall.RUSAGE_SELF, &usage); err != nil {
		return nil, err
	}
	var memory runtime.MemStats
	runtime.ReadMemStats(&memory)
	return map[string]any{"type": "resource", "wallMicros": time.Since(start).Microseconds(), "cpuMicros": usage.Utime.Sec*1000000 + int64(usage.Utime.Usec) + usage.Stime.Sec*1000000 + int64(usage.Stime.Usec), "maxRSSBytes": usage.Maxrss * 1024, "goHeapBytes": memory.HeapAlloc, "goroutines": runtime.NumGoroutine()}, nil
}
func sampleBuffer(kind string, clockRate uint32) *samplebuilder.SampleBuilder {
	// A single missing packet must not queue two seconds of complete Opus
	// samples. Allow five 20 ms packets for reordering and retain the gap.
	if kind == "audio" {
		return samplebuilder.New(5, &codecs.OpusPacket{}, clockRate)
	}
	return samplebuilder.New(100, &codecs.VP8Packet{}, clockRate)
}

func (s *counters) add(packets []*rtp.Packet) {
	if len(packets) == 0 {
		return
	}
	if s.Kind == "audio" {
		if len(packets) != 1 {
			return
		}
		duration, err := oggreader.ParsePacketDuration(packets[0].Payload)
		if err != nil || duration != 20*time.Millisecond {
			return
		}
	}
	for i := 1; i < len(packets); i++ {
		if packets[i].SequenceNumber != packets[i-1].SequenceNumber+1 {
			return
		}
	}
	if s.started {
		delta := packets[0].SequenceNumber - s.last
		if delta == 0 || delta >= 0x8000 {
			return
		}
		s.UnusablePacketGaps += uint64(delta - 1)
	}
	for _, packet := range packets {
		s.last = packet.SequenceNumber
		s.started = true
		s.Packets++
		s.Bytes += uint64(len(packet.Payload))
	}
	s.Samples++
}

func readRTP(ctx context.Context, p *peer, track *webrtc.TrackRemote, publication *lksdk.RemoteTrackPublication, rp *lksdk.RemoteParticipant) {
	kind := "video"
	if track.Kind() == webrtc.RTPCodecTypeAudio {
		if !strings.EqualFold(track.Codec().MimeType, webrtc.MimeTypeOpus) {
			return
		}
		kind = "audio"
	} else if !strings.EqualFold(track.Codec().MimeType, webrtc.MimeTypeVP8) {
		return
	}
	key := rp.Identity() + ":" + kind
	p.mu.Lock()
	if p.streams[key] != nil {
		p.mu.Unlock()
		return
	}
	s := &counters{Source: rp.Identity(), Kind: kind, publication: publication}
	p.streams[key] = s
	p.mu.Unlock()
	builder := sampleBuffer(kind, track.Codec().ClockRate)
	for ctx.Err() == nil {
		packet, _, err := track.ReadRTP()
		if err != nil {
			return
		}
		p.received.Add(1)
		builder.Push(packet)
		for {
			packets := builder.PopPackets()
			if len(packets) == 0 {
				break
			}
			p.mu.Lock()
			s.add(packets)
			p.mu.Unlock()
		}
	}
}

// Allow the controller to finish its last measurement and ask every peer
// to disconnect before the worker's independent safety timeout.
func workerLifetime(profile string) time.Duration {
	switch profile {
	case "turn-tls":
		return 90 * time.Second
	case "meeting":
		return 10 * time.Minute
	case "webinar":
		return 20*time.Minute + 20*time.Second
	}
	return 0
}

func main() {
	if runtime.GOOS != "linux" || len(os.Args) != 1 {
		os.Exit(1)
	}
	protoLogger.SetLogger(protoLogger.GetDiscardLogger(), "capacity")
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	profile := os.Getenv("CAPACITY_PROFILE")
	runLimit := workerLifetime(profile)
	if runLimit == 0 {
		os.Exit(1)
	}
	relayOnly := profile == "turn-tls"
	if relayOnly {
		if os.Getenv("SSL_CERT_FILE") != "/fixtures/ca.crt" {
			os.Exit(1)
		}
		cert, err := fixtureBytes("/fixtures/ca.crt")
		if err != nil || !x509.NewCertPool().AppendCertsFromPEM(cert) {
			os.Exit(1)
		}
	} else if os.Getenv("SSL_CERT_FILE") != "" {
		os.Exit(1)
	}
	ctx, cancel := context.WithTimeout(ctx, runLimit)
	defer cancel()
	video, audio, err := loadSamples("/fixtures/video.ivf", "/fixtures/audio.ogg")
	if err != nil {
		fmt.Println(`{"type":"fault","failure":"synthetic-fixtures"}`)
		os.Exit(1)
	}
	var output sync.Mutex
	emit := func(value any) { output.Lock(); defer output.Unlock(); json.NewEncoder(os.Stdout).Encode(value) }
	var peersMu sync.Mutex
	peers := map[int]*peer{}
	var closing atomic.Bool
	var failed atomic.Bool
	fail := func(label string) {
		if !closing.Load() && failed.CompareAndSwap(false, true) {
			emit(map[string]any{"type": "fault", "failure": label})
			cancel()
		}
	}
	slots := make(chan struct{}, 4)
	var joins sync.WaitGroup
	input := make(chan command)
	go func() {
		defer close(input)
		scanner := bufio.NewScanner(io.LimitReader(os.Stdin, 16<<20))
		scanner.Buffer(make([]byte, 4096), 16384)
		for scanner.Scan() {
			c, err := decodeCommand(scanner.Bytes())
			if err != nil {
				fail("invalid-command")
				return
			}
			select {
			case input <- c:
			case <-ctx.Done():
				return
			}
		}
	}()
	emit(map[string]any{"type": "ready", "videoSamples": len(video), "audioSamples": len(audio), "videoFps": 15, "videoWidth": 320, "videoHeight": 180})
	started := time.Now()
	go func() {
		ticker := time.NewTicker(time.Second)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				value, err := processResource(started)
				if err != nil {
					fail("resource-metrics")
					return
				}
				emit(value)
			}
		}
	}()
	var stopID int
loop:
	for {
		select {
		case <-ctx.Done():
			break loop
		case c, ok := <-input:
			if !ok {
				break loop
			}
			if closing.Load() && c.Type != "stop" && c.Type != "drain" {
				emit(map[string]any{"type": "fault", "failure": "command-after-end"})
				failed.Store(true)
				break loop
			}
			switch c.Type {
			case "join":
				if !validJoin(c, profile) {
					fail("invalid-join")
					break loop
				}
				peersMu.Lock()
				_, exists := peers[c.ID]
				if !exists {
					peers[c.ID] = &peer{id: c.ID, publisher: c.Publisher, streams: map[string]*counters{}}
				}
				p := peers[c.ID]
				peersMu.Unlock()
				if exists {
					fail("duplicate-peer")
					break loop
				}
				select {
				case slots <- struct{}{}:
				case <-ctx.Done():
					break loop
				}
				joins.Add(1)
				go func(c command, p *peer) {
					defer joins.Done()
					defer func() { <-slots }()
					p.room = lksdk.NewRoom(&lksdk.RoomCallback{OnDisconnected: func() { fail("disconnected") }, OnReconnecting: func() { fail("reconnecting") }, ParticipantCallback: lksdk.ParticipantCallback{
						OnTrackSubscribed: func(t *webrtc.TrackRemote, pub *lksdk.RemoteTrackPublication, rp *lksdk.RemoteParticipant) {
							go readRTP(ctx, p, t, pub, rp)
						},
						OnTrackSubscriptionFailed: func(string, *lksdk.RemoteParticipant) { fail("subscription-failed") },
					}})
					p.room.SetLogger(protoLogger.GetDiscardLogger())
					options := []lksdk.ConnectOption{lksdk.WithAutoSubscribe(!c.Publisher), lksdk.WithConnectTimeout(15 * time.Second)}
					if relayOnly {
						options = append(options, lksdk.WithICETransportPolicy(webrtc.ICETransportPolicyRelay))
					}
					if err := p.room.JoinWithContextAndToken(ctx, c.URL, c.Token, options...); err != nil {
						fail("join-failed")
						return
					}
					if c.Publisher {
						for _, spec := range []struct {
							mime, name string
							samples    []media.Sample
							source     livekit.TrackSource
						}{{webrtc.MimeTypeVP8, "synthetic-video", video, livekit.TrackSource_CAMERA}, {webrtc.MimeTypeOpus, "synthetic-audio", audio, livekit.TrackSource_MICROPHONE}} {
							capability := webrtc.RTPCodecCapability{MimeType: spec.mime, ClockRate: 90000}
							if spec.mime == webrtc.MimeTypeOpus {
								capability.ClockRate = 48000
								capability.Channels = 2
							}
							provider := &looper{samples: spec.samples}
							var track *lksdk.LocalTrack
							var err error
							track, err = lksdk.NewLocalTrack(capability, lksdk.WithRTCPHandler(func(packet rtcp.Packet) {
								provider.observeReport(packet, uint32(track.SSRC()), time.Since(started).Microseconds())
							}))
							if err != nil {
								fail("publish-track")
								return
							}
							if err = track.StartWrite(provider, nil); err != nil {
								fail("publish-writer")
								return
							}
							p.mu.Lock()
							if p.providers == nil {
								p.providers = make(map[string]*looper, 2)
							}
							p.providers[track.Kind().String()] = provider
							p.mu.Unlock()
							if _, err = p.room.LocalParticipant.PublishTrack(track, &lksdk.TrackPublicationOptions{Name: spec.name, Source: spec.source, VideoWidth: 320, VideoHeight: 180}); err != nil {
								fail("publish-failed")
								return
							}
						}
					}
					emit(map[string]any{"type": "joined", "id": c.ID, "publisher": c.Publisher, "identity": p.room.LocalParticipant.Identity()})
				}(c, p)
			case "snapshot":
				// Measure at the source, before JSON serialization and IPC.
				sampledAt := time.Since(started).Microseconds()
				peersMu.Lock()
				rows := make([]map[string]any, 0, len(peers))
				for _, p := range peers {
					p.mu.Lock()
					streams := make([]counters, 0, len(p.streams))
					for _, s := range p.streams {
						streams = append(streams, *s)
					}
					row := map[string]any{"id": p.id, "publisher": p.publisher, "streams": streams}
					if p.publisher {
						var provided []map[string]any
						for kind, provider := range p.providers {
							provided = append(provided, map[string]any{"kind": kind, "samples": provider.provided.Load(), "sfuReceiverReport": provider.reportSnapshot()})
						}
						row["providedStreams"] = provided
					}
					p.mu.Unlock()
					// Inspect the transport on the copies without blocking RTP readers.
					for i := range streams {
						transport(&streams[i])
					}
					rows = append(rows, row)
				}
				peersMu.Unlock()
				var memory runtime.MemStats
				runtime.ReadMemStats(&memory)
				emit(map[string]any{"type": "snapshot", "id": c.ID, "sampledMicros": sampledAt, "rows": rows, "goHeapBytes": memory.HeapAlloc, "goroutines": runtime.NumGoroutine()})
			case "expect-end":
				// Only after the final sample may the host deliberately close
				// every session. Keep peers alive until the API check completes.
				closing.Store(true)
				emit(map[string]any{"type": "expect-end", "id": c.ID, "peers": len(peers)})
			case "drain":
				if !closing.Load() {
					fail("unexpected-drain")
					break loop
				}
				// Count raw packets, including incomplete samples. Do not stop
				// the readers until the controller verifies that delivery ceased.
				var received uint64
				for _, p := range peers {
					received += p.received.Load()
				}
				emit(map[string]any{"type": "drain", "id": c.ID, "peers": len(peers), "received": received, "sampledMicros": time.Since(started).Microseconds()})
			case "stop":
				stopID = c.ID
				break loop
			default:
				fail("invalid-command")
				break loop
			}
		}
	}
	closing.Store(true)
	cancel()
	done := make(chan struct{})
	go func() {
		defer close(done)
		joins.Wait()
		var closes sync.WaitGroup
		for _, p := range peers {
			if p.room == nil {
				continue
			}
			closes.Add(1)
			go func(p *peer) { defer closes.Done(); p.room.Disconnect() }(p)
		}
		closes.Wait()
	}()
	select {
	case <-done:
		// An expired deadline, closed pipe or signal is not a stop request.
	case <-time.After(15 * time.Second):
		failed.Store(true)
	}
	clean := stopID > 0 && !failed.Load()
	emit(map[string]any{"type": "finished", "id": stopID, "clean": clean})
	if !clean {
		os.Exit(1)
	}
}

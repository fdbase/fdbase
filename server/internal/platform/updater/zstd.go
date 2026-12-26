package updater

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"math/bits"
)

// Pure-Go RFC 8878 Zstandard (zstd) streaming frame decoder with XXH64 content checksum
// verification and strict window/block memory caps (zero external dependencies, CGO_ENABLED=0).

const (
	zstdFrameMagic        uint32 = 0xFD2FB528
	zstdSkippableMagicMin uint32 = 0x184D2A50
	zstdSkippableMagicMax uint32 = 0x184D2A5F

	zstdMaxBlockSize  = 128 << 10 // 128 KiB per RFC 8878 §3.1.1.2
	zstdMaxWindowSize = 128 << 20 // 128 MiB cap against malicious window descriptors
	zstdMaxHuffBits   = 11
)

var (
	errZstdCorrupt = errors.New("zstd: corrupt or unsupported stream")
)

// NewZstdReader returns a streaming io.ReadCloser that decompresses one or more concatenated
// RFC 8878 Zstandard frames (and skippable metadata frames) from r. Like compress/gzip.NewReader,
// it eagerly validates the initial frame header so corrupt streams fail fast on open.
func NewZstdReader(r io.Reader) (io.ReadCloser, error) {
	if r == nil {
		return nil, fmt.Errorf("%w: nil zstd reader", ErrBundleInvalidFormat)
	}
	d := &zstdDecoder{r: r}
	for !d.inFrame {
		if err := d.step(); err != nil {
			if errors.Is(err, io.EOF) {
				return nil, fmt.Errorf("%w: empty zstd stream", ErrBundleInvalidFormat)
			}
			return nil, fmt.Errorf("%w: %v", ErrBundleInvalidFormat, err)
		}
	}
	return d, nil
}

type zstdDecoder struct {
	r      io.Reader
	outBuf []byte
	outPos int
	eof    bool
	err    error

	// Per-frame state
	inFrame          bool
	hasChecksum      bool
	hasFCS           bool
	expectedFCS      uint64
	frameProduced    uint64
	windowSize       int
	window           []byte // circular or sliding history buffer up to windowSize
	winPos           int
	winLen           int
	rep              [3]int
	xxh              xxh64State
	prevHuff         *zstdHuffTable
	prevLL           *zstdFSETable
	prevOF           *zstdFSETable
	prevML           *zstdFSETable
	lastBlockReached bool
}

func (d *zstdDecoder) Close() error {
	d.window = nil
	d.outBuf = nil
	return nil
}

func (d *zstdDecoder) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for {
		if d.outPos < len(d.outBuf) {
			n := copy(p, d.outBuf[d.outPos:])
			d.outPos += n
			if d.outPos == len(d.outBuf) {
				d.outBuf = d.outBuf[:0]
				d.outPos = 0
			}
			return n, nil
		}
		if d.err != nil {
			return 0, d.err
		}
		if d.eof {
			return 0, io.EOF
		}
		if err := d.step(); err != nil {
			if errors.Is(err, io.EOF) {
				d.eof = true
				return 0, io.EOF
			}
			d.err = fmt.Errorf("%w: %v", ErrBundleInvalidFormat, err)
			return 0, d.err
		}
	}
}

func (d *zstdDecoder) step() error {
	if !d.inFrame {
		var magicBuf [4]byte
		n, err := io.ReadFull(d.r, magicBuf[:])
		if errors.Is(err, io.EOF) && n == 0 {
			return io.EOF
		}
		if err != nil {
			return fmt.Errorf("%w: truncated frame magic", errZstdCorrupt)
		}
		magic := binary.LittleEndian.Uint32(magicBuf[:])
		if magic >= zstdSkippableMagicMin && magic <= zstdSkippableMagicMax {
			var sizeBuf [4]byte
			if _, err := io.ReadFull(d.r, sizeBuf[:]); err != nil {
				return fmt.Errorf("%w: truncated skippable frame size", errZstdCorrupt)
			}
			skipBytes := int64(binary.LittleEndian.Uint32(sizeBuf[:]))
			if _, err := io.CopyN(io.Discard, d.r, skipBytes); err != nil {
				return fmt.Errorf("%w: truncated skippable frame payload", errZstdCorrupt)
			}
			return nil
		}
		if magic != zstdFrameMagic {
			return fmt.Errorf("%w: invalid frame magic 0x%08x", errZstdCorrupt, magic)
		}
		if err := d.readFrameHeader(); err != nil {
			return err
		}
		return nil
	}

	if d.lastBlockReached {
		if d.hasChecksum {
			var csumBuf [4]byte
			if _, err := io.ReadFull(d.r, csumBuf[:]); err != nil {
				return fmt.Errorf("%w: truncated content checksum", errZstdCorrupt)
			}
			want := binary.LittleEndian.Uint32(csumBuf[:])
			got := uint32(d.xxh.sum64())
			if got != want {
				return fmt.Errorf("%w: content checksum mismatch (got 0x%08x, want 0x%08x)", errZstdCorrupt, got, want)
			}
		}
		if d.hasFCS && d.frameProduced != d.expectedFCS {
			return fmt.Errorf("%w: frame content size mismatch (got %d, want %d)", errZstdCorrupt, d.frameProduced, d.expectedFCS)
		}
		d.inFrame = false
		d.lastBlockReached = false
		return nil
	}

	return d.decodeNextBlock()
}

func (d *zstdDecoder) readFrameHeader() error {
	var fhdBuf [1]byte
	if _, err := io.ReadFull(d.r, fhdBuf[:]); err != nil {
		return fmt.Errorf("%w: truncated frame header descriptor", errZstdCorrupt)
	}
	fhd := fhdBuf[0]
	if (fhd & 0x18) != 0 { // unused + reserved bits MUST be zero
		return fmt.Errorf("%w: non-zero reserved bits in frame header descriptor 0x%02x", errZstdCorrupt, fhd)
	}
	fcsFlag := fhd >> 6
	singleSegment := ((fhd >> 5) & 1) != 0
	d.hasChecksum = ((fhd >> 2) & 1) != 0
	dictIDFlag := fhd & 3

	var winSize uint64
	if !singleSegment {
		var wdBuf [1]byte
		if _, err := io.ReadFull(d.r, wdBuf[:]); err != nil {
			return fmt.Errorf("%w: truncated window descriptor", errZstdCorrupt)
		}
		exp := uint(wdBuf[0] >> 3)
		mant := uint64(wdBuf[0] & 7)
		base := uint64(1) << (10 + exp)
		winSize = base + (base/8)*mant
	}

	didBytes := [4]int{0, 1, 2, 4}[dictIDFlag]
	if didBytes > 0 {
		var didBuf [4]byte
		if _, err := io.ReadFull(d.r, didBuf[:didBytes]); err != nil {
			return fmt.Errorf("%w: truncated dictionary ID", errZstdCorrupt)
		}
		var did uint32
		for i := 0; i < didBytes; i++ {
			did |= uint32(didBuf[i]) << (8 * i)
		}
		if did != 0 {
			return fmt.Errorf("%w: external dictionary ID %d is not supported", errZstdCorrupt, did)
		}
	}

	var fcsBytes int
	switch fcsFlag {
	case 0:
		if singleSegment {
			fcsBytes = 1
		}
	case 1:
		fcsBytes = 2
	case 2:
		fcsBytes = 4
	case 3:
		fcsBytes = 8
	}
	d.hasFCS = fcsBytes > 0
	d.expectedFCS = 0
	if fcsBytes > 0 {
		var fcsBuf [8]byte
		if _, err := io.ReadFull(d.r, fcsBuf[:fcsBytes]); err != nil {
			return fmt.Errorf("%w: truncated frame content size", errZstdCorrupt)
		}
		switch fcsBytes {
		case 1:
			d.expectedFCS = uint64(fcsBuf[0])
		case 2:
			d.expectedFCS = uint64(binary.LittleEndian.Uint16(fcsBuf[:2])) + 256
		case 4:
			d.expectedFCS = uint64(binary.LittleEndian.Uint32(fcsBuf[:4]))
		case 8:
			d.expectedFCS = binary.LittleEndian.Uint64(fcsBuf[:8])
		}
	}
	if singleSegment {
		winSize = d.expectedFCS
	}
	if winSize > zstdMaxWindowSize {
		return fmt.Errorf("%w: window size %d exceeds %d limit", errZstdCorrupt, winSize, zstdMaxWindowSize)
	}
	if winSize == 0 {
		winSize = 1024
	}
	d.windowSize = int(winSize)
	if cap(d.window) < d.windowSize {
		// Allocate lazily in reasonable chunks or exact windowSize when <= 8 MiB; grow on demand up to windowSize.
		initAlloc := d.windowSize
		if initAlloc > (1 << 20) {
			initAlloc = 1 << 20
		}
		d.window = make([]byte, 0, initAlloc)
	}
	d.window = d.window[:0]
	d.winPos = 0
	d.winLen = 0

	d.frameProduced = 0
	d.rep = [3]int{1, 4, 8}
	d.prevHuff = nil
	d.prevLL = nil
	d.prevOF = nil
	d.prevML = nil
	d.lastBlockReached = false
	if d.hasChecksum {
		d.xxh.reset(0)
	}
	d.inFrame = true
	return nil
}

func (d *zstdDecoder) appendOutput(chunk []byte) {
	if len(chunk) == 0 {
		return
	}
	d.outBuf = append(d.outBuf, chunk...)
	d.frameProduced += uint64(len(chunk))
	if d.hasChecksum {
		d.xxh.update(chunk)
	}
	d.appendHistory(chunk)
}

func (d *zstdDecoder) appendOutputByte(b byte) {
	d.outBuf = append(d.outBuf, b)
	d.frameProduced++
	if d.hasChecksum {
		var tmp [1]byte
		tmp[0] = b
		d.xxh.update(tmp[:])
	}
	d.appendHistoryByte(b)
}

func (d *zstdDecoder) appendHistory(chunk []byte) {
	if d.windowSize <= 0 || len(chunk) == 0 {
		return
	}
	if len(chunk) >= d.windowSize {
		tail := chunk[len(chunk)-d.windowSize:]
		if len(d.window) < d.windowSize {
			d.window = make([]byte, d.windowSize)
		}
		copy(d.window, tail)
		d.winPos = 0
		d.winLen = d.windowSize
		return
	}
	if len(d.window) < d.windowSize {
		need := len(d.window) + len(chunk)
		if need <= d.windowSize {
			d.window = append(d.window, chunk...)
			d.winLen = len(d.window)
			if d.winLen == d.windowSize {
				d.winPos = 0
			} else {
				d.winPos = d.winLen
			}
			return
		}
		// Transition from growing slice to full circular ring buffer of size d.windowSize.
		full := make([]byte, d.windowSize)
		keepOld := d.windowSize - len(chunk)
		copy(full, d.window[len(d.window)-keepOld:])
		copy(full[keepOld:], chunk)
		d.window = full
		d.winPos = 0
		d.winLen = d.windowSize
		return
	}
	first := d.windowSize - d.winPos
	if len(chunk) <= first {
		copy(d.window[d.winPos:], chunk)
		d.winPos += len(chunk)
		if d.winPos == d.windowSize {
			d.winPos = 0
		}
	} else {
		copy(d.window[d.winPos:], chunk[:first])
		rem := len(chunk) - first
		copy(d.window[0:], chunk[first:])
		d.winPos = rem
	}
	d.winLen = d.windowSize
}

func (d *zstdDecoder) appendHistoryByte(b byte) {
	if d.windowSize <= 0 {
		return
	}
	if len(d.window) < d.windowSize {
		d.window = append(d.window, b)
		d.winLen = len(d.window)
		if d.winLen == d.windowSize {
			d.winPos = 0
		} else {
			d.winPos = d.winLen
		}
		return
	}
	d.window[d.winPos] = b
	d.winPos++
	if d.winPos == d.windowSize {
		d.winPos = 0
	}
	d.winLen = d.windowSize
}

func (d *zstdDecoder) historyByteAtOffset(offset int) (byte, error) {
	if offset <= 0 || offset > d.winLen {
		return 0, fmt.Errorf("%w: match offset %d out of bounds (history=%d)", errZstdCorrupt, offset, d.winLen)
	}
	if len(d.window) < d.windowSize {
		return d.window[d.winLen-offset], nil
	}
	idx := d.winPos - offset
	if idx < 0 {
		idx += d.windowSize
	}
	return d.window[idx], nil
}

func (d *zstdDecoder) decodeNextBlock() error {
	var hdr [3]byte
	if _, err := io.ReadFull(d.r, hdr[:]); err != nil {
		return fmt.Errorf("%w: truncated block header", errZstdCorrupt)
	}
	bh := uint32(hdr[0]) | (uint32(hdr[1]) << 8) | (uint32(hdr[2]) << 16)
	lastBlock := (bh & 1) != 0
	blockType := (bh >> 1) & 3
	blockSize := int(bh >> 3)

	if blockSize > zstdMaxBlockSize {
		return fmt.Errorf("%w: block size %d exceeds 128 KiB limit", errZstdCorrupt, blockSize)
	}

	switch blockType {
	case 0: // Raw_Block
		if blockSize > 0 {
			raw := make([]byte, blockSize)
			if _, err := io.ReadFull(d.r, raw); err != nil {
				return fmt.Errorf("%w: truncated raw block", errZstdCorrupt)
			}
			d.appendOutput(raw)
		}
	case 1: // RLE_Block
		var b [1]byte
		if _, err := io.ReadFull(d.r, b[:]); err != nil {
			return fmt.Errorf("%w: truncated RLE block", errZstdCorrupt)
		}
		if blockSize > 0 {
			buf := make([]byte, blockSize)
			for i := range buf {
				buf[i] = b[0]
			}
			d.appendOutput(buf)
		}
	case 2: // Compressed_Block
		if blockSize <= 0 {
			return fmt.Errorf("%w: empty compressed block", errZstdCorrupt)
		}
		comp := make([]byte, blockSize)
		if _, err := io.ReadFull(d.r, comp); err != nil {
			return fmt.Errorf("%w: truncated compressed block", errZstdCorrupt)
		}
		if err := d.decodeCompressedBlock(comp); err != nil {
			return err
		}
	default:
		return fmt.Errorf("%w: reserved block type 3", errZstdCorrupt)
	}

	if lastBlock {
		d.lastBlockReached = true
	}
	return nil
}

func (d *zstdDecoder) decodeCompressedBlock(src []byte) error {
	literals, rest, err := d.decodeLiteralsSection(src)
	if err != nil {
		return err
	}
	return d.decodeSequencesSection(rest, literals)
}

func (d *zstdDecoder) decodeLiteralsSection(src []byte) ([]byte, []byte, error) {
	if len(src) == 0 {
		return nil, nil, fmt.Errorf("%w: empty literals section", errZstdCorrupt)
	}
	litType := src[0] & 3
	sizeFmt := (src[0] >> 2) & 3

	switch litType {
	case 0, 1: // Raw_Literals_Block or RLE_Literals_Block
		var regenSize, hdrBytes int
		switch sizeFmt {
		case 0, 2:
			hdrBytes = 1
			regenSize = int(src[0] >> 3)
		case 1:
			if len(src) < 2 {
				return nil, nil, fmt.Errorf("%w: truncated raw/rle literals header", errZstdCorrupt)
			}
			hdrBytes = 2
			regenSize = int((uint32(src[0]) >> 4) | (uint32(src[1]) << 4))
		case 3:
			if len(src) < 3 {
				return nil, nil, fmt.Errorf("%w: truncated raw/rle literals header", errZstdCorrupt)
			}
			hdrBytes = 3
			regenSize = int((uint32(src[0]) >> 4) | (uint32(src[1]) << 4) | (uint32(src[2]) << 12))
		}
		if regenSize > zstdMaxBlockSize {
			return nil, nil, fmt.Errorf("%w: literals regenerated size %d exceeds 128 KiB", errZstdCorrupt, regenSize)
		}
		if litType == 0 {
			if len(src) < hdrBytes+regenSize {
				return nil, nil, fmt.Errorf("%w: truncated raw literals payload", errZstdCorrupt)
			}
			out := make([]byte, regenSize)
			copy(out, src[hdrBytes:hdrBytes+regenSize])
			return out, src[hdrBytes+regenSize:], nil
		}
		if len(src) < hdrBytes+1 {
			return nil, nil, fmt.Errorf("%w: truncated RLE literals byte", errZstdCorrupt)
		}
		rleByte := src[hdrBytes]
		out := make([]byte, regenSize)
		for i := range out {
			out[i] = rleByte
		}
		return out, src[hdrBytes+1:], nil

	case 2, 3: // Compressed_Literals_Block or Treeless_Literals_Block
		var regenSize, compSize, hdrBytes, numStreams int
		switch sizeFmt {
		case 0:
			numStreams = 1
			hdrBytes = 3
			if len(src) < 3 {
				return nil, nil, fmt.Errorf("%w: truncated huffman literals header", errZstdCorrupt)
			}
			v := (uint32(src[0]) >> 4) | (uint32(src[1]) << 4) | (uint32(src[2]) << 12)
			regenSize = int(v & 0x3FF)
			compSize = int((v >> 10) & 0x3FF)
		case 1:
			numStreams = 4
			hdrBytes = 3
			if len(src) < 3 {
				return nil, nil, fmt.Errorf("%w: truncated huffman literals header", errZstdCorrupt)
			}
			v := (uint32(src[0]) >> 4) | (uint32(src[1]) << 4) | (uint32(src[2]) << 12)
			regenSize = int(v & 0x3FF)
			compSize = int((v >> 10) & 0x3FF)
		case 2:
			numStreams = 4
			hdrBytes = 4
			if len(src) < 4 {
				return nil, nil, fmt.Errorf("%w: truncated huffman literals header", errZstdCorrupt)
			}
			v := (uint32(src[0]) >> 4) | (uint32(src[1]) << 4) | (uint32(src[2]) << 12) | (uint32(src[3]) << 20)
			regenSize = int(v & 0x3FFF)
			compSize = int((v >> 14) & 0x3FFF)
		case 3:
			numStreams = 4
			hdrBytes = 5
			if len(src) < 5 {
				return nil, nil, fmt.Errorf("%w: truncated huffman literals header", errZstdCorrupt)
			}
			v := (uint64(src[0]) >> 4) | (uint64(src[1]) << 4) | (uint64(src[2]) << 12) | (uint64(src[3]) << 20) | (uint64(src[4]) << 28)
			regenSize = int(v & 0x3FFFF)
			compSize = int((v >> 18) & 0x3FFFF)
		}
		if regenSize > zstdMaxBlockSize || len(src) < hdrBytes+compSize {
			return nil, nil, fmt.Errorf("%w: invalid huffman literals sizes (regen=%d comp=%d)", errZstdCorrupt, regenSize, compSize)
		}
		payload := src[hdrBytes : hdrBytes+compSize]
		rest := src[hdrBytes+compSize:]

		var huff *zstdHuffTable
		if litType == 2 {
			tbl, treeBytes, tErr := decodeHuffmanTree(payload)
			if tErr != nil {
				return nil, nil, tErr
			}
			d.prevHuff = tbl
			huff = tbl
			payload = payload[treeBytes:]
		} else {
			if d.prevHuff == nil {
				return nil, nil, fmt.Errorf("%w: treeless literals without prior huffman tree", errZstdCorrupt)
			}
			huff = d.prevHuff
		}

		out := make([]byte, regenSize)
		if numStreams == 1 {
			if err := huff.decodeStream(payload, out); err != nil {
				return nil, nil, err
			}
			return out, rest, nil
		}
		if len(payload) < 6 {
			return nil, nil, fmt.Errorf("%w: truncated 4-stream jump table", errZstdCorrupt)
		}
		s1 := int(binary.LittleEndian.Uint16(payload[0:2]))
		s2 := int(binary.LittleEndian.Uint16(payload[2:4]))
		s3 := int(binary.LittleEndian.Uint16(payload[4:6]))
		streams := payload[6:]
		if s1+s2+s3 > len(streams) {
			return nil, nil, fmt.Errorf("%w: 4-stream jump table exceeds literals payload", errZstdCorrupt)
		}
		seg := (regenSize + 3) / 4
		if seg*3 > regenSize {
			return nil, nil, fmt.Errorf("%w: invalid 4-stream regenerated size %d", errZstdCorrupt, regenSize)
		}
		if err := huff.decodeStream(streams[:s1], out[0:seg]); err != nil {
			return nil, nil, err
		}
		if err := huff.decodeStream(streams[s1:s1+s2], out[seg:2*seg]); err != nil {
			return nil, nil, err
		}
		if err := huff.decodeStream(streams[s1+s2:s1+s2+s3], out[2*seg:3*seg]); err != nil {
			return nil, nil, err
		}
		if err := huff.decodeStream(streams[s1+s2+s3:], out[3*seg:regenSize]); err != nil {
			return nil, nil, err
		}
		return out, rest, nil
	}
	return nil, nil, fmt.Errorf("%w: invalid literals type", errZstdCorrupt)
}

// --- Backward Bitstream Reader (RFC 8878 §4.1.1 / §4.2.1.2) ---

type zstdBackBitReader struct {
	src     []byte
	bitPos  int // index of next highest bit to consume (0 .. totalBits-1), decrements down to -1
}

func newZstdBackBitReader(src []byte) (*zstdBackBitReader, error) {
	if len(src) == 0 {
		return nil, fmt.Errorf("%w: empty backward bitstream", errZstdCorrupt)
	}
	lastByte := src[len(src)-1]
	if lastByte == 0 {
		return nil, fmt.Errorf("%w: missing sentinel bit in backward bitstream", errZstdCorrupt)
	}
	highBit := 7 - bits.LeadingZeros8(lastByte)
	totalBits := (len(src)-1)*8 + highBit
	return &zstdBackBitReader{
		src:    src,
		bitPos: totalBits - 1,
	}, nil
}

func (b *zstdBackBitReader) bitsRemaining() int {
	return b.bitPos + 1
}

// peekBits reads up to n bits (0 <= n <= 32) from the current top of the backward stream,
// padding with trailing zeros if fewer than n bits remain (required for Huffman table lookups).
func (b *zstdBackBitReader) peekBits(n int) uint32 {
	if n <= 0 || b.bitPos < 0 {
		return 0
	}
	var val uint32
	for i := 0; i < n; i++ {
		pos := b.bitPos - i
		val <<= 1
		if pos >= 0 {
			byteIdx := pos >> 3
			bitIdx := uint(pos & 7)
			if ((b.src[byteIdx] >> bitIdx) & 1) != 0 {
				val |= 1
			}
		}
	}
	return val
}

func (b *zstdBackBitReader) readBits(n int) (uint32, error) {
	if n == 0 {
		return 0, nil
	}
	if n < 0 || n > 32 || b.bitsRemaining() < n {
		return 0, fmt.Errorf("%w: backward bitstream underflow (need %d, have %d)", errZstdCorrupt, n, b.bitsRemaining())
	}
	v := b.peekBits(n)
	b.bitPos -= n
	return v, nil
}

// readBitsPadded reads n bits, zero-padding past the bottom of the stream (used for FSE weight termination).
func (b *zstdBackBitReader) readBitsPadded(n int) uint32 {
	if n <= 0 {
		return 0
	}
	v := b.peekBits(n)
	b.bitPos -= n
	return v
}

// --- Huffman Prefix Table (RFC 8878 §4.2.1) ---

type zstdHuffEntry struct {
	symbol  byte
	numBits uint8
}

type zstdHuffTable struct {
	maxBits int
	entries []zstdHuffEntry
}

func decodeHuffmanTree(src []byte) (*zstdHuffTable, int, error) {
	if len(src) == 0 {
		return nil, 0, fmt.Errorf("%w: empty huffman tree header", errZstdCorrupt)
	}
	hdr := src[0]
	var weights []uint8
	var consumed int

	if hdr < 128 {
		compBytes := int(hdr)
		if compBytes == 0 || len(src) < 1+compBytes {
			return nil, 0, fmt.Errorf("%w: truncated FSE-compressed huffman weights", errZstdCorrupt)
		}
		fsePayload := src[1 : 1+compBytes]
		normCounts, accLog, hdrLen, err := readFSEDistribution(fsePayload, 12, 6)
		if err != nil {
			return nil, 0, err
		}
		wTable, err := buildFSEWeightTable(normCounts, accLog)
		if err != nil {
			return nil, 0, err
		}
		br, err := newZstdBackBitReader(fsePayload[hdrLen:])
		if err != nil {
			return nil, 0, err
		}
		s1, err := br.readBits(accLog)
		if err != nil {
			return nil, 0, err
		}
		s2, err := br.readBits(accLog)
		if err != nil {
			return nil, 0, err
		}
		weights = make([]uint8, 0, 256)
		for {
			e1 := wTable[s1]
			weights = append(weights, e1.symbol)
			if len(weights) > 255 {
				return nil, 0, fmt.Errorf("%w: huffman weights overflow (>255)", errZstdCorrupt)
			}
			if br.bitsRemaining() < int(e1.numBits) {
				weights = append(weights, wTable[s2].symbol)
				break
			}
			s1 = uint32(e1.newStateBase) + br.readBitsPadded(int(e1.numBits))

			e2 := wTable[s2]
			weights = append(weights, e2.symbol)
			if len(weights) > 255 {
				return nil, 0, fmt.Errorf("%w: huffman weights overflow (>255)", errZstdCorrupt)
			}
			if br.bitsRemaining() < int(e2.numBits) {
				weights = append(weights, wTable[s1].symbol)
				break
			}
			s2 = uint32(e2.newStateBase) + br.readBitsPadded(int(e2.numBits))
		}
		if len(weights) > 255 {
			return nil, 0, fmt.Errorf("%w: huffman weights count %d exceeds 255", errZstdCorrupt, len(weights))
		}
		consumed = 1 + compBytes
	} else {
		numWeights := int(hdr) - 127
		byteCount := (numWeights + 1) / 2
		if len(src) < 1+byteCount {
			return nil, 0, fmt.Errorf("%w: truncated direct huffman weights", errZstdCorrupt)
		}
		weights = make([]uint8, numWeights)
		for i := 0; i < numWeights; i++ {
			b := src[1+i/2]
			if i%2 == 0 {
				weights[i] = b >> 4
			} else {
				weights[i] = b & 0x0F
			}
		}
		consumed = 1 + byteCount
	}

	var weightSum uint32
	for _, w := range weights {
		if w > zstdMaxHuffBits {
			return nil, 0, fmt.Errorf("%w: huffman weight %d exceeds max %d", errZstdCorrupt, w, zstdMaxHuffBits)
		}
		if w > 0 {
			weightSum += uint32(1) << (w - 1)
		}
	}
	if weightSum == 0 {
		return nil, 0, fmt.Errorf("%w: all-zero huffman weights", errZstdCorrupt)
	}
	maxBits := bits.Len32(weightSum) // smallest power of 2 strictly greater than weightSum is 1 << maxBits
	if maxBits > zstdMaxHuffBits {
		return nil, 0, fmt.Errorf("%w: huffman maxBits %d exceeds 11", errZstdCorrupt, maxBits)
	}
	totalCap := uint32(1) << maxBits
	leftOver := totalCap - weightSum
	if leftOver == 0 || (leftOver&(leftOver-1)) != 0 {
		return nil, 0, fmt.Errorf("%w: invalid huffman weight sum %d (leftOver=%d not power of 2)", errZstdCorrupt, weightSum, leftOver)
	}
	lastWeight := uint8(bits.TrailingZeros32(leftOver) + 1)
	weights = append(weights, lastWeight)
	if len(weights) > 256 {
		return nil, 0, fmt.Errorf("%w: huffman symbols exceed 256", errZstdCorrupt)
	}

	entries := make([]zstdHuffEntry, totalCap)
	idx := uint32(0)
	for w := uint8(1); w <= uint8(maxBits); w++ {
		span := uint32(1) << (w - 1)
		nb := uint8(maxBits + 1 - int(w))
		for sym, sw := range weights {
			if sw == w {
				ent := zstdHuffEntry{symbol: byte(sym), numBits: nb}
				for k := uint32(0); k < span; k++ {
					entries[idx+k] = ent
				}
				idx += span
			}
		}
	}
	if idx != totalCap {
		return nil, 0, fmt.Errorf("%w: huffman table fill mismatch (%d != %d)", errZstdCorrupt, idx, totalCap)
	}
	return &zstdHuffTable{maxBits: maxBits, entries: entries}, consumed, nil
}

func (h *zstdHuffTable) decodeStream(comp []byte, dst []byte) error {
	if len(dst) == 0 {
		return nil
	}
	br, err := newZstdBackBitReader(comp)
	if err != nil {
		return err
	}
	for i := range dst {
		if br.bitsRemaining() <= 0 {
			return fmt.Errorf("%w: huffman stream ended early at byte %d/%d", errZstdCorrupt, i, len(dst))
		}
		code := br.peekBits(h.maxBits)
		ent := h.entries[code]
		if _, err := br.readBits(int(ent.numBits)); err != nil {
			return err
		}
		dst[i] = ent.symbol
	}
	if br.bitsRemaining() != 0 {
		return fmt.Errorf("%w: huffman stream left %d unconsumed bits", errZstdCorrupt, br.bitsRemaining())
	}
	return nil
}

// --- FSE Distribution & Sequence Tables (RFC 8878 §4.1 & §3.1.1.3) ---

type zstdFSEEntry struct {
	symbol       uint8
	numBits      uint8
	newStateBase uint16
}

type zstdFSETable struct {
	accLog  int
	entries []zstdFSEEntry
}

func readFSEDistribution(src []byte, maxSymbol int, maxAccLog int) ([]int16, int, int, error) {
	if len(src) == 0 {
		return nil, 0, 0, fmt.Errorf("%w: empty FSE distribution", errZstdCorrupt)
	}
	var bitPos int
	readFwdBits := func(n int) (uint32, error) {
		if n == 0 {
			return 0, nil
		}
		if (bitPos+n+7)/8 > len(src) {
			return 0, fmt.Errorf("%w: FSE header bitstream truncated", errZstdCorrupt)
		}
		var v uint32
		for i := 0; i < n; i++ {
			bIdx := (bitPos + i) >> 3
			sh := uint((bitPos + i) & 7)
			if ((src[bIdx] >> sh) & 1) != 0 {
				v |= 1 << uint(i)
			}
		}
		bitPos += n
		return v, nil
	}
	peekFwdBits := func(n int) uint32 {
		var v uint32
		for i := 0; i < n; i++ {
			bIdx := (bitPos + i) >> 3
			if bIdx >= len(src) {
				break
			}
			sh := uint((bitPos + i) & 7)
			if ((src[bIdx] >> sh) & 1) != 0 {
				v |= 1 << uint(i)
			}
		}
		return v
	}
	advanceFwdBits := func(n int) error {
		if (bitPos+n+7)/8 > len(src) {
			return fmt.Errorf("%w: FSE header advance out of bounds", errZstdCorrupt)
		}
		bitPos += n
		return nil
	}

	low4, err := readFwdBits(4)
	if err != nil {
		return nil, 0, 0, err
	}
	accLog := int(low4) + 5
	if accLog > maxAccLog {
		return nil, 0, 0, fmt.Errorf("%w: FSE accuracy log %d exceeds max %d", errZstdCorrupt, accLog, maxAccLog)
	}

	remaining := (1 << accLog) + 1
	counts := make([]int16, maxSymbol+1)
	sym := 0
	prevZero := false

	for remaining > 1 && sym <= maxSymbol {
		if prevZero {
			for sym <= maxSymbol {
				rep2 := peekFwdBits(2)
				if err := advanceFwdBits(2); err != nil {
					return nil, 0, 0, err
				}
				if rep2 == 3 {
					sym += 3
				} else {
					sym += int(rep2)
					break
				}
			}
			if sym > maxSymbol {
				break
			}
		}

		maxBits := bits.Len(uint(remaining))
		thresh := (1 << maxBits) - 1 - remaining
		smallMask := uint32((1 << (maxBits - 1)) - 1)
		raw := peekFwdBits(maxBits)
		var val int
		if int(raw&smallMask) < thresh {
			val = int(raw & smallMask)
			if err := advanceFwdBits(maxBits - 1); err != nil {
				return nil, 0, 0, err
			}
		} else {
			val = int(raw)
			if val > int(smallMask) {
				val -= thresh
			}
			if err := advanceFwdBits(maxBits); err != nil {
				return nil, 0, 0, err
			}
		}

		prob := val - 1
		counts[sym] = int16(prob)
		if prob == -1 {
			remaining--
		} else {
			remaining -= prob
		}
		prevZero = (prob == 0)
		sym++
	}

	if remaining != 1 || sym > maxSymbol+1 {
		return nil, 0, 0, fmt.Errorf("%w: invalid FSE distribution sum (remaining=%d sym=%d)", errZstdCorrupt, remaining, sym)
	}
	bytesUsed := (bitPos + 7) / 8
	return counts[:sym], accLog, bytesUsed, nil
}

func buildFSEDecodeTable(normCounts []int16, accLog int) (*zstdFSETable, error) {
	tableSize := 1 << accLog
	tableMask := tableSize - 1
	step := (tableSize >> 1) + (tableSize >> 3) + 3

	symbols := make([]uint8, tableSize)
	symbolNext := make([]uint16, len(normCounts))
	highThreshold := tableSize - 1

	var sum int
	for s, c := range normCounts {
		switch {
		case c == 0:
			continue
		case c == -1:
			if highThreshold < 0 {
				return nil, fmt.Errorf("%w: FSE low-prob overflow", errZstdCorrupt)
			}
			symbols[highThreshold] = uint8(s)
			highThreshold--
			symbolNext[s] = 1
			sum++
		case c > 0:
			symbolNext[s] = uint16(c)
			sum += int(c)
		default:
			return nil, fmt.Errorf("%w: invalid FSE count %d", errZstdCorrupt, c)
		}
	}
	if sum != tableSize {
		return nil, fmt.Errorf("%w: FSE count sum %d != %d", errZstdCorrupt, sum, tableSize)
	}

	pos := 0
	for s, c := range normCounts {
		for i := int16(0); i < c; i++ {
			symbols[pos] = uint8(s)
			pos = (pos + step) & tableMask
			for pos > highThreshold {
				pos = (pos + step) & tableMask
			}
		}
	}
	if pos != 0 {
		return nil, fmt.Errorf("%w: FSE symbol spread did not wrap to 0 (pos=%d)", errZstdCorrupt, pos)
	}

	entries := make([]zstdFSEEntry, tableSize)
	for i := 0; i < tableSize; i++ {
		s := symbols[i]
		nextState := int(symbolNext[s])
		symbolNext[s]++
		nb := accLog - (bits.Len(uint(nextState)) - 1)
		newBase := (nextState << nb) - tableSize
		entries[i] = zstdFSEEntry{
			symbol:       s,
			numBits:      uint8(nb),
			newStateBase: uint16(newBase),
		}
	}
	return &zstdFSETable{accLog: accLog, entries: entries}, nil
}

func buildFSEWeightTable(normCounts []int16, accLog int) ([]zstdFSEEntry, error) {
	t, err := buildFSEDecodeTable(normCounts, accLog)
	if err != nil {
		return nil, err
	}
	return t.entries, nil
}

func buildRLEFSETable(sym uint8) *zstdFSETable {
	return &zstdFSETable{
		accLog:  0,
		entries: []zstdFSEEntry{{symbol: sym, numBits: 0, newStateBase: 0}},
	}
}

var (
	zstdPredefLLCounts = []int16{4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1, -1, -1, -1, -1}
	zstdPredefMLCounts = []int16{1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1}
	zstdPredefOFCounts = []int16{1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1}

	zstdLLBaseline = [36]uint32{
		0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
		16, 18, 20, 22, 24, 28, 32, 40, 48, 64, 128, 256, 512, 1024, 2048, 4096,
		8192, 16384, 32768, 65536,
	}
	zstdLLExtraBits = [36]uint8{
		0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
		1, 1, 1, 1, 2, 2, 3, 3, 4, 6, 7, 8, 9, 10, 11, 12,
		13, 14, 15, 16,
	}
	zstdMLBaseline = [53]uint32{
		3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18,
		19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34,
		35, 37, 39, 41, 43, 47, 51, 59, 67, 83, 99, 131, 259, 515, 1027, 2051,
		4099, 8195, 16387, 32771, 65539,
	}
	zstdMLExtraBits = [53]uint8{
		0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
		0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
		1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11,
		12, 13, 14, 15, 16,
	}

	zstdPredefLLTable = mustBuildFSE(zstdPredefLLCounts, 6)
	zstdPredefMLTable = mustBuildFSE(zstdPredefMLCounts, 6)
	zstdPredefOFTable = mustBuildFSE(zstdPredefOFCounts, 5)
)

func mustBuildFSE(counts []int16, accLog int) *zstdFSETable {
	t, err := buildFSEDecodeTable(counts, accLog)
	if err != nil {
		panic(err)
	}
	return t
}

func resolveSeqTable(
	mode uint8,
	src []byte,
	predef *zstdFSETable,
	prev **zstdFSETable,
	maxSym int,
	maxAccLog int,
) (*zstdFSETable, []byte, error) {
	switch mode {
	case 0: // Predefined_Mode
		*prev = predef
		return predef, src, nil
	case 1: // RLE_Mode
		if len(src) == 0 || int(src[0]) > maxSym {
			return nil, nil, fmt.Errorf("%w: invalid RLE sequence table symbol", errZstdCorrupt)
		}
		t := buildRLEFSETable(src[0])
		*prev = t
		return t, src[1:], nil
	case 2: // FSE_Compressed_Mode
		counts, accLog, used, err := readFSEDistribution(src, maxSym, maxAccLog)
		if err != nil {
			return nil, nil, err
		}
		t, err := buildFSEDecodeTable(counts, accLog)
		if err != nil {
			return nil, nil, err
		}
		*prev = t
		return t, src[used:], nil
	case 3: // Repeat_Mode
		if *prev == nil {
			return nil, nil, fmt.Errorf("%w: repeat sequence mode without prior table", errZstdCorrupt)
		}
		return *prev, src, nil
	default:
		return nil, nil, fmt.Errorf("%w: unknown sequence mode %d", errZstdCorrupt, mode)
	}
}

func (d *zstdDecoder) decodeSequencesSection(src []byte, literals []byte) error {
	if len(src) == 0 {
		return fmt.Errorf("%w: empty sequences section", errZstdCorrupt)
	}
	var numSeqs int
	b0 := src[0]
	switch {
	case b0 == 0:
		if len(src) != 1 {
			return fmt.Errorf("%w: trailing bytes after zero-sequence header", errZstdCorrupt)
		}
		d.appendOutput(literals)
		return nil
	case b0 < 128:
		numSeqs = int(b0)
		src = src[1:]
	case b0 < 255:
		if len(src) < 2 {
			return fmt.Errorf("%w: truncated 2-byte sequence count", errZstdCorrupt)
		}
		numSeqs = ((int(b0) - 128) << 8) + int(src[1])
		src = src[2:]
	default:
		if len(src) < 3 {
			return fmt.Errorf("%w: truncated 3-byte sequence count", errZstdCorrupt)
		}
		numSeqs = int(src[1]) + (int(src[2]) << 8) + 0x7F00
		src = src[3:]
	}

	if len(src) == 0 {
		return fmt.Errorf("%w: missing sequence compression modes byte", errZstdCorrupt)
	}
	modes := src[0]
	if (modes & 3) != 0 {
		return fmt.Errorf("%w: non-zero reserved bits in sequence compression modes", errZstdCorrupt)
	}
	src = src[1:]

	llMode := (modes >> 6) & 3
	ofMode := (modes >> 4) & 3
	mlMode := (modes >> 2) & 3

	var err error
	var llTable, ofTable, mlTable *zstdFSETable
	if llTable, src, err = resolveSeqTable(llMode, src, zstdPredefLLTable, &d.prevLL, 35, 9); err != nil {
		return err
	}
	if ofTable, src, err = resolveSeqTable(ofMode, src, zstdPredefOFTable, &d.prevOF, 31, 8); err != nil {
		return err
	}
	if mlTable, src, err = resolveSeqTable(mlMode, src, zstdPredefMLTable, &d.prevML, 52, 9); err != nil {
		return err
	}

	br, err := newZstdBackBitReader(src)
	if err != nil {
		return err
	}
	llState, err := br.readBits(llTable.accLog)
	if err != nil {
		return err
	}
	ofState, err := br.readBits(ofTable.accLog)
	if err != nil {
		return err
	}
	mlState, err := br.readBits(mlTable.accLog)
	if err != nil {
		return err
	}

	litPos := 0
	var blockProduced int
	for i := 0; i < numSeqs; i++ {
		llEnt := llTable.entries[llState]
		ofEnt := ofTable.entries[ofState]
		mlEnt := mlTable.entries[mlState]

		if ofEnt.symbol > 31 || llEnt.symbol >= 36 || mlEnt.symbol >= 53 {
			return fmt.Errorf("%w: sequence symbol out of range", errZstdCorrupt)
		}

		// RFC 8878 §3.1.1.3.2: read extra bits in strict order OF, ML, LL.
		ofExtra, err := br.readBits(int(ofEnt.symbol))
		if err != nil {
			return err
		}
		offsetVal := (uint64(1) << ofEnt.symbol) + uint64(ofExtra)

		mlExtra, err := br.readBits(int(zstdMLExtraBits[mlEnt.symbol]))
		if err != nil {
			return err
		}
		mlVal := int(zstdMLBaseline[mlEnt.symbol] + mlExtra)

		llExtra, err := br.readBits(int(zstdLLExtraBits[llEnt.symbol]))
		if err != nil {
			return err
		}
		llVal := int(zstdLLBaseline[llEnt.symbol] + llExtra)

		if i < numSeqs-1 {
			// RFC 8878 §3.1.1.3.2: update FSE states in strict order LL, ML, OF.
			llNext, err := br.readBits(int(llEnt.numBits))
			if err != nil {
				return err
			}
			llState = uint32(llEnt.newStateBase) + llNext

			mlNext, err := br.readBits(int(mlEnt.numBits))
			if err != nil {
				return err
			}
			mlState = uint32(mlEnt.newStateBase) + mlNext

			ofNext, err := br.readBits(int(ofEnt.numBits))
			if err != nil {
				return err
			}
			ofState = uint32(ofEnt.newStateBase) + ofNext
		}

		if litPos+llVal > len(literals) {
			return fmt.Errorf("%w: sequence literal length %d exceeds literals buffer (%d/%d)", errZstdCorrupt, llVal, litPos, len(literals))
		}
		blockProduced += llVal + mlVal
		if blockProduced > zstdMaxBlockSize {
			return fmt.Errorf("%w: decompressed block exceeds 128 KiB limit (%d)", errZstdCorrupt, blockProduced)
		}

		var actualOffset int
		if offsetVal > 3 {
			if offsetVal-3 > uint64(d.windowSize) {
				return fmt.Errorf("%w: offset %d exceeds window size %d", errZstdCorrupt, offsetVal-3, d.windowSize)
			}
			actualOffset = int(offsetVal - 3)
			d.rep[2] = d.rep[1]
			d.rep[1] = d.rep[0]
			d.rep[0] = actualOffset
		} else {
			if llVal == 0 {
				switch offsetVal {
				case 1:
					actualOffset = d.rep[1]
					d.rep[1] = d.rep[0]
					d.rep[0] = actualOffset
				case 2:
					actualOffset = d.rep[2]
					d.rep[2] = d.rep[1]
					d.rep[1] = d.rep[0]
					d.rep[0] = actualOffset
				case 3:
					actualOffset = d.rep[0] - 1
					if actualOffset <= 0 {
						return fmt.Errorf("%w: repeat offset_value=3 with rep[0]=%d produced <= 0 offset", errZstdCorrupt, d.rep[0])
					}
					d.rep[2] = d.rep[1]
					d.rep[1] = d.rep[0]
					d.rep[0] = actualOffset
				}
			} else {
				switch offsetVal {
				case 1:
					actualOffset = d.rep[0]
				case 2:
					actualOffset = d.rep[1]
					d.rep[1] = d.rep[0]
					d.rep[0] = actualOffset
				case 3:
					actualOffset = d.rep[2]
					d.rep[2] = d.rep[1]
					d.rep[1] = d.rep[0]
					d.rep[0] = actualOffset
				}
			}
		}

		if llVal > 0 {
			d.appendOutput(literals[litPos : litPos+llVal])
			litPos += llVal
		}
		for m := 0; m < mlVal; m++ {
			b, hErr := d.historyByteAtOffset(actualOffset)
			if hErr != nil {
				return hErr
			}
			d.appendOutputByte(b)
		}
	}

	if br.bitsRemaining() != 0 {
		return fmt.Errorf("%w: sequence bitstream left %d unconsumed bits", errZstdCorrupt, br.bitsRemaining())
	}

	if litPos < len(literals) {
		rem := literals[litPos:]
		if blockProduced+len(rem) > zstdMaxBlockSize {
			return fmt.Errorf("%w: trailing literals exceed 128 KiB block limit", errZstdCorrupt)
		}
		d.appendOutput(rem)
	}
	return nil
}

// --- Pure-Go XXH64 (RFC 8878 §3.1.1 Content Checksum = low 32 bits of XXH64(seed=0)) ---

const (
	xxhPrime64_1 uint64 = 11400714785074694791
	xxhPrime64_2 uint64 = 14029467366897019727
	xxhPrime64_3 uint64 = 1609587929392839161
	xxhPrime64_4 uint64 = 9650029242287828579
	xxhPrime64_5 uint64 = 2870177450012600261
)

type xxh64State struct {
	v1, v2, v3, v4 uint64
	totalLen       uint64
	mem            [32]byte
	memSize        int
	seed           uint64
}

func (x *xxh64State) reset(seed uint64) {
	x.seed = seed
	x.v1 = seed + xxhPrime64_1 + xxhPrime64_2
	x.v2 = seed + xxhPrime64_2
	x.v3 = seed
	x.v4 = seed - xxhPrime64_1
	x.totalLen = 0
	x.memSize = 0
}

func xxh64Round(acc, input uint64) uint64 {
	acc += input * xxhPrime64_2
	acc = bits.RotateLeft64(acc, 31)
	acc *= xxhPrime64_1
	return acc
}

func xxh64MergeRound(acc, val uint64) uint64 {
	val = xxh64Round(0, val)
	acc ^= val
	acc = acc*xxhPrime64_1 + xxhPrime64_4
	return acc
}

func (x *xxh64State) update(p []byte) {
	x.totalLen += uint64(len(p))
	if x.memSize+len(p) < 32 {
		copy(x.mem[x.memSize:], p)
		x.memSize += len(p)
		return
	}
	if x.memSize > 0 {
		fill := 32 - x.memSize
		copy(x.mem[x.memSize:], p[:fill])
		x.v1 = xxh64Round(x.v1, binary.LittleEndian.Uint64(x.mem[0:8]))
		x.v2 = xxh64Round(x.v2, binary.LittleEndian.Uint64(x.mem[8:16]))
		x.v3 = xxh64Round(x.v3, binary.LittleEndian.Uint64(x.mem[16:24]))
		x.v4 = xxh64Round(x.v4, binary.LittleEndian.Uint64(x.mem[24:32]))
		p = p[fill:]
		x.memSize = 0
	}
	for len(p) >= 32 {
		x.v1 = xxh64Round(x.v1, binary.LittleEndian.Uint64(p[0:8]))
		x.v2 = xxh64Round(x.v2, binary.LittleEndian.Uint64(p[8:16]))
		x.v3 = xxh64Round(x.v3, binary.LittleEndian.Uint64(p[16:24]))
		x.v4 = xxh64Round(x.v4, binary.LittleEndian.Uint64(p[24:32]))
		p = p[32:]
	}
	if len(p) > 0 {
		copy(x.mem[:], p)
		x.memSize = len(p)
	}
}

func (x *xxh64State) sum64() uint64 {
	var h64 uint64
	if x.totalLen >= 32 {
		h64 = bits.RotateLeft64(x.v1, 1) + bits.RotateLeft64(x.v2, 7) + bits.RotateLeft64(x.v3, 12) + bits.RotateLeft64(x.v4, 18)
		h64 = xxh64MergeRound(h64, x.v1)
		h64 = xxh64MergeRound(h64, x.v2)
		h64 = xxh64MergeRound(h64, x.v3)
		h64 = xxh64MergeRound(h64, x.v4)
	} else {
		h64 = x.seed + xxhPrime64_5
	}
	h64 += x.totalLen

	p := x.mem[:x.memSize]
	for len(p) >= 8 {
		k1 := xxh64Round(0, binary.LittleEndian.Uint64(p[0:8]))
		h64 ^= k1
		h64 = bits.RotateLeft64(h64, 27)*xxhPrime64_1 + xxhPrime64_4
		p = p[8:]
	}
	if len(p) >= 4 {
		h64 ^= uint64(binary.LittleEndian.Uint32(p[0:4])) * xxhPrime64_1
		h64 = bits.RotateLeft64(h64, 23)*xxhPrime64_2 + xxhPrime64_3
		p = p[4:]
	}
	for len(p) > 0 {
		h64 ^= uint64(p[0]) * xxhPrime64_5
		h64 = bits.RotateLeft64(h64, 11) * xxhPrime64_1
		p = p[1:]
	}

	h64 ^= h64 >> 33
	h64 *= xxhPrime64_2
	h64 ^= h64 >> 29
	h64 *= xxhPrime64_3
	h64 ^= h64 >> 32
	return h64
}

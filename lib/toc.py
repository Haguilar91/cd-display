# Print the CD table of contents as JSON [[track, start_sector, control], ...] using only
# the kernel's ioctls, which do not disturb playback. Track 170 is the lead-out; control
# bit 4 marks a data track. Read only. Run as: python3 -I toc.py /dev/srN
import fcntl
import json
import os
import re
import struct
import sys

CDROMREADTOCHDR = 0x5305
CDROMREADTOCENTRY = 0x5306
CDROM_LBA = 1
LEADOUT = 0xAA

if len(sys.argv) != 2 or not re.fullmatch(r'/dev/sr[0-9]+', sys.argv[1]):
    sys.exit('usage: toc.py /dev/srN')

fd = os.open(sys.argv[1], os.O_RDONLY | os.O_NONBLOCK)
try:
    header = bytearray(2)
    fcntl.ioctl(fd, CDROMREADTOCHDR, header)
    entries = []
    for track in list(range(header[0], header[1] + 1)) + [LEADOUT]:
        # struct cdrom_tocentry: track, adr:4/ctrl:4, format, address (int), datamode
        entry = bytearray(struct.pack('BBBxiBxxx', track, 0, CDROM_LBA, 0, 0))
        fcntl.ioctl(fd, CDROMREADTOCENTRY, entry)
        entries.append([track, struct.unpack_from('i', entry, 4)[0], entry[1] >> 4])
finally:
    os.close(fd)
print(json.dumps(entries))

# Retiring plain computer links

On **2027-09-01 at 00:00 UTC**, Runtime stops opening computer links over HTTP or WS. Existing plain connections stop on their next message or heartbeat. Linked computers use the encrypted link port for discovery, pairing, tickets, events and signed unlink notices.

Before the cutoff, check that each computer has an encrypted link in Nodes and that its peer runs a version with that support. Pair again over the encrypted port if an older saved link has no pinned key or its certificate changed.

Existing encrypted connections survive the cutoff on older computers. Older versions that open invitations over plain HTTP need the HTTPS link address or an update. An HTTP-only computer reports a connection failure until it is updated and paired again. Devices and local programs continue to use the transport configured for their listener.

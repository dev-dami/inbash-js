# Alpine i386 for v86: bzImage + initramfs (whole rootfs lives in the initrd).
# Adapted from v86 tools/docker/alpine (BSD-2-Clause). Differences: no 9p,
# no openrc; busybox init starts the inbashd agent on ttyS0 (no login shell).
# Baked packages (curl jq sqlite) and their APKINDEX stay in the image so
# `apk add curl jq sqlite` succeeds offline (no NIC by default).

# Stage 1: take the kernel out of linux-virt, plus only the virtio-net
# and virtio-console modules (8250 serial and gzip initramfs support are built in).
FROM --platform=linux/386 docker.io/i386/alpine:3.21.0 AS kernel
RUN apk add --no-cache linux-virt kmod && cp /boot/vmlinuz-virt /vmlinuz && \
    rel=$(cat /usr/share/kernel/virt/kernel.release) && echo $rel > /kernel.release && \
    grep -E 'CONFIG_(VIRTIO_PCI|VIRTIO_NET|SERIAL_8250|NET_9P|9P_FS)=' /boot/config-virt; \
    mkdir -p /mods && \
    for m in virtio_net virtio_pci virtio_console; do modprobe -S $rel --show-depends $m; done | \
      awk '/^insmod/{print $2}' | sort -u | while read f; do \
        mkdir -p /mods$(dirname $f) && cp $f /mods$f; done && \
    cp /lib/modules/$rel/modules.order /lib/modules/$rel/modules.builtin* /mods/lib/modules/$rel/ && \
    depmod -b /mods $rel && find /mods -type f

# Stage 2: the guest rootfs. Base alpine = busybox + apk-tools + musl.
FROM --platform=linux/386 docker.io/i386/alpine:3.21.0 AS rootfs
RUN apk add curl jq sqlite && apk info -v | sort > /etc/inbash-packages
COPY inittab /etc/inittab
COPY inbashd /usr/sbin/inbashd
COPY inbash /usr/bin/inbash
# Only the virtio-net and virtio-console modules (and deps): v86 networking and the bulk channel.
COPY --from=kernel /mods/lib/modules /lib/modules
RUN chmod 755 /usr/sbin/inbashd /usr/bin/inbash && \
    echo localhost > /etc/hostname && \
    passwd -d root && ln -s /sbin/init /init && \
    busybox --list | grep -qx setsid && busybox --list | grep -qx stat && \
    busybox --list | grep -qx base64 && echo | base64 -w0 >/dev/null

# Stage 3: pack rootfs into a gzip newc cpio with /dev/console present.
FROM docker.io/alpine:3.21.0 AS pack
RUN apk add --no-cache cpio
COPY --from=rootfs / /rootfs/
RUN cd /rootfs && rm -f .dockerenv && mkdir -p dev proc sys tmp run && \
    mknod -m 600 dev/console c 5 1 && mknod -m 666 dev/null c 1 3 && \
    find . | cpio -o -H newc --quiet | gzip -9 > /initrd.gz

FROM scratch AS dist
COPY --from=kernel /vmlinuz /kernel.release /
COPY --from=pack /initrd.gz /
COPY --from=rootfs /etc/inbash-packages /packages.txt

# Alpine i386 for v86: bzImage + initramfs (whole rootfs lives in the initrd).
# Adapted from v86 tools/docker/alpine (BSD-2-Clause). Differences: no 9p,
# no openrc; busybox init starts the inbashd agent on ttyS0 (no login shell).
# Baked packages (curl jq sqlite) and their APKINDEX stay in the image so
# `apk add curl jq sqlite` succeeds offline (no NIC by default).
#
# Reproducibility: base images are pinned by index digest and every explicitly
# installed apk package by exact version (the pinned list is the ARG block
# below; build.sh hashes this file, so changing a pin changes the cache key).
# Alpine's v3.21 mirrors keep only the latest revision of a package, so a pin
# can stop resolving after an upstream security bump: update the pin, rebuild.
ARG I386_ALPINE=docker.io/i386/alpine:3.21.0@sha256:7b0f18085272db228a5b32fd67f4de1e9690bfae60990971bdb0a324347e2401
ARG ALPINE=docker.io/alpine:3.21.0@sha256:21dc6063fd678b478f57c0e13f47560d0ea4eeba26dfc947b2a4f81f686b9f45
ARG PIN_LINUX_VIRT=6.12.120-r0
ARG PIN_KMOD=33-r2
ARG PIN_CURL=8.14.1-r3
ARG PIN_JQ=1.8.2-r0
ARG PIN_SQLITE=3.48.0-r4
ARG PIN_CPIO=2.15-r0
ARG PIN_IPTABLES=1.8.11-r1

# Stage 1: take the kernel out of linux-virt, plus only the virtio-net
# and virtio-console modules (8250 serial and gzip initramfs support are built in).
FROM --platform=linux/386 ${I386_ALPINE} AS kernel
ARG PIN_LINUX_VIRT PIN_KMOD
RUN apk add --no-cache linux-virt=$PIN_LINUX_VIRT kmod=$PIN_KMOD && cp /boot/vmlinuz-virt /vmlinuz && \
    rel=$(cat /usr/share/kernel/virt/kernel.release) && echo $rel > /kernel.release && \
    grep -E 'CONFIG_(VIRTIO_PCI|VIRTIO_NET|SERIAL_8250|NET_9P|9P_FS)=' /boot/config-virt; \
    mkdir -p /mods && \
    for m in virtio_net virtio_pci virtio_console xt_owner iptable_filter ipt_REJECT ip6table_filter ip6t_REJECT; do modprobe -S $rel --show-depends $m; done | \
      awk '/^insmod/{print $2}' | sort -u | while read f; do \
        mkdir -p /mods$(dirname $f) && cp $f /mods$f; done && \
    cp /lib/modules/$rel/modules.order /lib/modules/$rel/modules.builtin* /mods/lib/modules/$rel/ && \
    depmod -b /mods $rel && find /mods -type f

# Stage 2: the guest rootfs. Base alpine = busybox + apk-tools + musl.
FROM --platform=linux/386 ${I386_ALPINE} AS rootfs
ARG PIN_CURL PIN_JQ PIN_SQLITE PIN_IPTABLES
ARG INBASH_UID_POOL=32
RUN apk add curl=$PIN_CURL jq=$PIN_JQ sqlite=$PIN_SQLITE iptables=$PIN_IPTABLES iptables-legacy=$PIN_IPTABLES && apk info -v | sort > /etc/inbash-packages
COPY inittab /etc/inittab
COPY inbashd /usr/sbin/inbashd
COPY inbash /usr/bin/inbash
# Only the virtio-net and virtio-console modules (and deps): v86 networking and the bulk channel.
COPY --from=kernel /mods/lib/modules /lib/modules
RUN chmod 755 /usr/sbin/inbashd /usr/bin/inbash && \
    echo localhost > /etc/hostname && \
    ln -s /sbin/init /init && \
    sed -i 's/^root:[^:]*:/root:!:/' /etc/shadow && grep -q '^root:!:' /etc/shadow && \
    for i in $(seq 1 $INBASH_UID_POOL); do \
      addgroup -g $((10000 + i)) inb$i && adduser -D -H -h /tmp -s /bin/sh -u $((10000 + i)) -G inb$i inb$i; done && \
    echo $INBASH_UID_POOL > /etc/inbash-uidpool && \
    find / -xdev -perm -4000 -type f -exec chmod u-s {} + && \
    find / -xdev -perm -2000 -type f -exec chmod g-s {} + && \
    test -z "$(find / -xdev -perm /6000 -type f)" && \
    ww=$(find / -xdev \( -perm -0002 -type f \) -o \( -perm -0002 -type d ! -perm -1000 \)) && \
    { [ -z "$ww" ] || { echo "world-writable (non-sticky): $ww" >&2; false; }; } && \
    busybox --list | grep -qx setsid && busybox --list | grep -qx stat && \
    busybox --list | grep -qx base64 && echo | base64 -w0 >/dev/null

# Stage 3: pack rootfs into a gzip newc cpio with /dev/console present.
FROM ${ALPINE} AS pack
ARG PIN_CPIO
RUN apk add --no-cache cpio=$PIN_CPIO
COPY --from=rootfs / /rootfs/
RUN cd /rootfs && rm -f .dockerenv && mkdir -p dev proc sys tmp run && \
    mknod -m 600 dev/console c 5 1 && mknod -m 666 dev/null c 1 3 && \
    find . | cpio -o -H newc --quiet | gzip -9 > /initrd.gz

FROM scratch AS dist
COPY --from=kernel /vmlinuz /kernel.release /
COPY --from=pack /initrd.gz /
COPY --from=rootfs /etc/inbash-packages /packages.txt

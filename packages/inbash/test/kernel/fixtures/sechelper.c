/* sechelper: i386 static test helper for test/kernel/sec.test.ts (no libc, raw int 0x80).
 * Busybox has no way to open O_PATH or create SysV/POSIX IPC objects, hence a native helper.
 *   sechelper opath <path> <prog> [args...]   open <path> O_PATH at fd 7, then execve <prog>
 *   sechelper ipc                             create one SysV shm, msg queue, sem set and POSIX mq "secq"
 * Build: gcc -m32 -static -nostdlib -Os -fno-pic -fno-stack-protector -s -o sechelper sechelper.c
 * The test embeds the binary as base64 (SECHELPER_B64 in sec.test.ts). */
static long sys(long n, long a, long b, long c) {
  long r;
  __asm__ volatile("int $0x80" : "=a"(r) : "a"(n), "b"(a), "c"(b), "d"(c) : "memory");
  return r;
}
static long sys4(long n, long a, long b, long c, long d) {
  long r;
  __asm__ volatile("int $0x80" : "=a"(r) : "a"(n), "b"(a), "c"(b), "d"(c), "S"(d) : "memory");
  return r;
}
__asm__(".globl _start\n_start:\n mov %esp,%eax\n push %eax\n call cmain\n");
void cmain(long *sp) {
  long argc = sp[0];
  char **argv = (char **)(sp + 1);
  char **envp = argv + argc + 1;
  if (argc >= 4 && argv[1][0] == 'o') {
    long fd = sys(5, (long)argv[2], 010000000 /* O_PATH */, 0);
    if (fd < 0) sys(1, 3, 0, 0);
    if (fd != 7) { sys(63, fd, 7, 0); sys(6, fd, 0, 0); }
    sys(11, (long)argv[3], (long)(argv + 3), (long)envp);
    sys(1, 127, 0, 0);
  }
  if (argc >= 2 && argv[1][0] == 'i') {
    long bad = 0;
    bad |= sys4(117, 23, 0, 4096, 01600) < 0;  /* ipc(SHMGET, IPC_PRIVATE, 4096, IPC_CREAT|0600) */
    bad |= sys4(117, 13, 0, 01600, 0) < 0;     /* ipc(MSGGET, IPC_PRIVATE, IPC_CREAT|0600) */
    bad |= sys4(117, 2, 0, 1, 01600) < 0;      /* ipc(SEMGET, IPC_PRIVATE, 1, IPC_CREAT|0600) */
    bad |= sys4(277, (long)"secq", 0102, 0600, 0) < 0; /* mq_open("secq", O_CREAT|O_RDWR, 0600, NULL) */
    sys(1, bad, 0, 0);
  }
  sys(1, 2, 0, 0);
}

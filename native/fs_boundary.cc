#include <cerrno>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <fcntl.h>
#include <node_api.h>
#include <string>
#include <sys/file.h>
#include <sys/param.h>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>
#if defined(__APPLE__)
#include <sys/stdio.h>
#endif
#if defined(__linux__)
#include <linux/openat2.h>
#include <sys/syscall.h>
#endif
#ifndef MAXSYMLINKS
#define MAXSYMLINKS 32
#endif

namespace {
struct Handle {
  int fd;
  bool read_only;
};
void throw_errno(napi_env env, const char *op) {
  std::string message = std::string(op) + ": " + std::strerror(errno);
  napi_throw_error(env, nullptr, message.c_str());
}
napi_value wrap_fd(napi_env env, int fd, bool read_only = false) {
  auto *h = new Handle{fd, read_only};
  napi_value out;
  napi_create_external(
      env, h,
      [](napi_env, void *p, void *) {
        auto *h = static_cast<Handle *>(p);
        if (h->fd >= 0)
          close(h->fd);
        delete h;
      },
      nullptr, &out);
  return out;
}
Handle *get(napi_env env, napi_value v) {
  Handle *h = nullptr;
  if (napi_get_value_external(env, v, reinterpret_cast<void **>(&h)) !=
          napi_ok ||
      !h || h->fd < 0) {
    napi_throw_error(env, "ERR_INVALID_HANDLE",
                     "Invalid or closed directory handle");
    return nullptr;
  }
  return h;
}
bool reject_read_only(napi_env env, Handle *h, const char *operation) {
  if (!h->read_only)
    return false;
  napi_throw_error(env, "ERR_READ_ONLY_HANDLE", operation);
  return true;
}
napi_value open_root_impl(napi_env env, napi_callback_info info,
                          bool require_private) {
  size_t n = 2;
  napi_value a[2];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  size_t len = 0;
  napi_get_value_string_utf8(env, a[0], nullptr, 0, &len);
  std::string path(len + 1, '\0');
  napi_get_value_string_utf8(env, a[0], path.data(), len + 1, &len);
  bool create = false;
  if (n > 1 && napi_get_value_bool(env, a[1], &create) != napi_ok) {
    napi_throw_type_error(env, "ERR_CREATE_MODE",
                          "Expected optional create boolean");
    return nullptr;
  }
  if (!require_private && (n > 1 || create)) {
    napi_throw_type_error(env, "ERR_READ_ONLY_ROOT",
                          "Read-only source root does not support creation");
    return nullptr;
  }
  if (path.empty() || path[0] != '/') {
    char *cwd = getcwd(nullptr, 0);
    if (!cwd) {
      throw_errno(env, "getcwd");
      return nullptr;
    }
    path = std::string(cwd) + "/" + path;
    free(cwd);
  }
  int fd = -1;
  int created_parent = -1;
  bool created = false;
#if defined(__linux__)
  int fsroot = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (fsroot < 0) {
    throw_errno(env, "open filesystem root");
    return nullptr;
  }
  if (create) {
    size_t slash = path.find_last_of('/');
    std::string leaf = path.substr(slash == std::string::npos ? 0 : slash + 1);
    std::string parent_path = slash == 0 ? "/" : path.substr(0, slash);
    if (leaf.empty() || leaf == "." || leaf == "..") {
      close(fsroot);
      napi_throw_error(env, "ERR_INVALID_NAME",
                       "Ledger root must have a final directory name");
      return nullptr;
    }
    struct open_how parent_how {};
    parent_how.flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC;
    parent_how.resolve = RESOLVE_IN_ROOT | RESOLVE_NO_MAGICLINKS;
    created_parent =
        static_cast<int>(syscall(SYS_openat2, fsroot, parent_path.c_str(),
                                 &parent_how, sizeof(parent_how)));
    int parent_error = errno;
    close(fsroot);
    if (created_parent < 0) {
      errno = parent_error;
      if (errno == ENOSYS || errno == EINVAL) {
        napi_throw_error(env, "ERR_OPENAT2_UNAVAILABLE",
                         "Kernel openat2 resolution is required; no pathname "
                         "fallback is permitted");
        return nullptr;
      }
      throw_errno(env, "openat2 ledger parent");
      return nullptr;
    }
    fd = openat(created_parent, leaf.c_str(),
                O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    if (fd < 0 && errno == ENOENT) {
      if (mkdirat(created_parent, leaf.c_str(), 0700) == 0)
        created = true;
      else if (errno != EEXIST) {
        int e = errno;
        close(created_parent);
        errno = e;
        throw_errno(env, "mkdirat ledger root");
        return nullptr;
      }
      fd = openat(created_parent, leaf.c_str(),
                  O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    }
  } else {
    struct open_how how {};
    how.flags = O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW;
    how.resolve = RESOLVE_IN_ROOT | RESOLVE_NO_MAGICLINKS;
    fd = static_cast<int>(
        syscall(SYS_openat2, fsroot, path.c_str(), &how, sizeof(how)));
    int open_error = errno;
    close(fsroot);
    if (fd < 0) {
      errno = open_error;
      if (errno == ENOSYS || errno == EINVAL) {
        napi_throw_error(env, "ERR_OPENAT2_UNAVAILABLE",
                         "Kernel openat2 resolution is required; no pathname "
                         "fallback is permitted");
        return nullptr;
      }
      throw_errno(env, "openat2 root");
      return nullptr;
    }
  }
  if (fd < 0) {
    int e = errno;
    if (created_parent >= 0)
      close(created_parent);
    errno = e;
    throw_errno(env, "openat ledger root");
    return nullptr;
  }
#else
  fd = open("/", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (fd < 0) {
    throw_errno(env, "open filesystem root");
    return nullptr;
  }
#endif
#if !defined(__linux__)
  std::deque<std::string> pending;
  size_t pos = 1;
  while (pos <= path.size()) {
    size_t end = path.find('/', pos);
    if (end == std::string::npos)
      end = path.size();
    if (end > pos)
      pending.push_back(path.substr(pos, end - pos));
    pos = end + 1;
    if (end == path.size())
      break;
  }
  std::vector<int> stack{fd};
  unsigned links = 0;
  while (!pending.empty()) {
    std::string c = pending.front();
    pending.pop_front();
    if (c.empty() || c == ".")
      continue;
    if (c == "..") {
      if (stack.size() > 1) {
        int actual =
            openat(stack.back(), "..", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (actual < 0) {
          int saved = errno;
          for (int d : stack)
            close(d);
          errno = saved;
          throw_errno(env, "openat parent");
          return nullptr;
        }
        struct stat a {
        }, b{};
        if (fstat(actual, &a) < 0 || fstat(stack[stack.size() - 2], &b) < 0 ||
            a.st_dev != b.st_dev || a.st_ino != b.st_ino) {
          close(actual);
          for (int d : stack)
            close(d);
          napi_throw_error(env, "ERR_PATH_CHANGED",
                           "Directory parent changed during resolution");
          return nullptr;
        }
        close(actual);
        close(stack.back());
        stack.pop_back();
      }
      continue;
    }
    int next =
        openat(stack.back(), c.c_str(),
               O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
    if (next < 0 && create && pending.empty() && errno == ENOENT) {
      if (mkdirat(stack.back(), c.c_str(), 0700) == 0)
        created = true;
      else if (errno != EEXIST) {
        int e = errno;
        for (int d : stack)
          close(d);
        errno = e;
        throw_errno(env, "mkdirat ledger root");
        return nullptr;
      }
      next = openat(stack.back(), c.c_str(),
                    O_RDONLY | O_DIRECTORY | O_CLOEXEC | O_NOFOLLOW);
    }
    struct stat link_info {};
    bool is_link = next < 0 &&
                   fstatat(stack.back(), c.c_str(), &link_info,
                           AT_SYMLINK_NOFOLLOW) == 0 &&
                   S_ISLNK(link_info.st_mode);
    if (is_link) {
      if (pending.empty()) {
        for (int d : stack)
          close(d);
        napi_throw_error(env, "ERR_FINAL_SYMLINK",
                         "Final ledger component cannot be a symlink");
        return nullptr;
      }
      if (++links > MAXSYMLINKS) {
        for (int d : stack)
          close(d);
        napi_throw_error(env, "ERR_SYMLINK_LOOP", "Too many symbolic links");
        return nullptr;
      }
      struct stat before {
      }, after{};
      if (fstatat(stack.back(), c.c_str(), &before, AT_SYMLINK_NOFOLLOW) < 0) {
        for (int d : stack)
          close(d);
        throw_errno(env, "fstatat symlink");
        return nullptr;
      }
      char target[PATH_MAX + 1];
      ssize_t count = readlinkat(stack.back(), c.c_str(), target, PATH_MAX);
      if (count < 0) {
        for (int d : stack)
          close(d);
        throw_errno(env, "readlinkat");
        return nullptr;
      }
      if (fstatat(stack.back(), c.c_str(), &after, AT_SYMLINK_NOFOLLOW) < 0 ||
          before.st_dev != after.st_dev || before.st_ino != after.st_ino ||
          !S_ISLNK(after.st_mode)) {
        for (int d : stack)
          close(d);
        napi_throw_error(env, "ERR_PATH_CHANGED",
                         "Symlink changed while being resolved");
        return nullptr;
      }
      std::string link(target, static_cast<size_t>(count));
      std::deque<std::string> parts;
      size_t p = 0;
      while (p <= link.size()) {
        size_t e = link.find('/', p);
        if (e == std::string::npos)
          e = link.size();
        if (e > p)
          parts.push_back(link.substr(p, e - p));
        p = e + 1;
        if (e == link.size())
          break;
      }
      if (!link.empty() && link[0] == '/') {
        while (stack.size() > 1) {
          close(stack.back());
          stack.pop_back();
        }
      }
      while (!parts.empty()) {
        pending.push_front(parts.back());
        parts.pop_back();
      }
      continue;
    }
    if (next < 0) {
      int saved = errno;
      for (int d : stack)
        close(d);
      errno = saved;
      throw_errno(env, "openat directory component");
      return nullptr;
    }
    stack.push_back(next);
  }
  fd = stack.back();
  if (created && stack.size() > 1)
    created_parent = stack[stack.size() - 2];
  for (size_t i = 0; i + 1 < stack.size(); i++) {
    if (stack[i] != created_parent)
      close(stack[i]);
  }
#endif
  struct stat st {};
  if (fstat(fd, &st) < 0) {
    int e = errno;
    close(fd);
    if (created_parent >= 0)
      close(created_parent);
    errno = e;
    throw_errno(env, "validate root");
    return nullptr;
  }
  if (!S_ISDIR(st.st_mode) || st.st_uid != getuid() ||
      (require_private && (st.st_mode & 0077) != 0) ||
      (!require_private && (st.st_mode & 0022) != 0)) {
    close(fd);
    if (created_parent >= 0)
      close(created_parent);
    errno = EPERM;
    throw_errno(env, "validate root");
    return nullptr;
  }
  if (created) {
    if (fsync(fd) < 0 || fsync(created_parent) < 0) {
      int e = errno;
      close(fd);
      if (created_parent >= 0)
        close(created_parent);
      errno = e;
      throw_errno(env, "sync created ledger root and parent");
      return nullptr;
    }
  }
  if (created_parent >= 0)
    close(created_parent);
  return wrap_fd(env, fd, !require_private);
}
napi_value open_root(napi_env env, napi_callback_info info) {
  return open_root_impl(env, info, true);
}
napi_value open_read_root(napi_env env, napi_callback_info info) {
  return open_root_impl(env, info, false);
}
napi_value open_child(napi_env env, napi_callback_info info) {
  size_t n = 3;
  napi_value a[3];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  size_t len = 0;
  napi_get_value_string_utf8(env, a[1], nullptr, 0, &len);
  std::string name(len + 1, '\0');
  napi_get_value_string_utf8(env, a[1], name.data(), len + 1, &len);
  int flags = 0;
  napi_get_value_int32(env, a[2], &flags);
  if (h->read_only &&
      ((flags & O_ACCMODE) != O_RDONLY || (flags & (O_CREAT | O_TRUNC | O_APPEND)))) {
    napi_throw_error(env, "ERR_READ_ONLY_HANDLE",
                     "Cannot open a writable child from a read-only root");
    return nullptr;
  }
  if (name.find('/') != std::string::npos || name == "." || name == "..") {
    napi_throw_error(env, "ERR_INVALID_NAME", "Expected one child name");
    return nullptr;
  }
  int fd = openat(h->fd, name.c_str(),
                  flags | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK, 0600);
  if (fd < 0) {
    throw_errno(env, "openat");
    return nullptr;
  }
  return wrap_fd(env, fd, h->read_only);
}
napi_value close_handle(napi_env env, napi_callback_info info) {
  size_t n = 1;
  napi_value a[1];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  int r = close(h->fd);
  h->fd = -1;
  if (r < 0) {
    throw_errno(env, "close");
    return nullptr;
  }
  napi_value u;
  napi_get_undefined(env, &u);
  return u;
}
napi_value sync_handle(napi_env env, napi_callback_info info) {
  size_t n = 1;
  napi_value a[1];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  if (fsync(h->fd) < 0) {
    throw_errno(env, "fsync");
    return nullptr;
  }
  napi_value u;
  napi_get_undefined(env, &u);
  return u;
}
napi_value read_handle(napi_env env, napi_callback_info info) {
  size_t n = 2;
  napi_value a[2];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  int32_t size = 0;
  if (n != 2 || napi_get_value_int32(env, a[1], &size) != napi_ok || size < 0 ||
      size > 1048576) {
    napi_throw_range_error(env, "ERR_READ_SIZE",
                           "Read size must be between 0 and 1 MiB");
    return nullptr;
  }
  std::string b(static_cast<size_t>(size), '\0');
  ssize_t r;
  do {
    r = read(h->fd, b.data(), b.size());
  } while (r < 0 && errno == EINTR);
  if (r < 0) {
    throw_errno(env, "read");
    return nullptr;
  }
  if (r == 0) {
    napi_value eof;
    napi_get_null(env, &eof);
    return eof;
  }
  napi_value out;
  napi_create_string_utf8(env, b.data(), static_cast<size_t>(r), &out);
  return out;
}
napi_value read_bytes(napi_env env, napi_callback_info info) {
  size_t n = 2;
  napi_value a[2];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  int32_t size = 0;
  if (napi_get_value_int32(env, a[1], &size) != napi_ok || size < 0 ||
      size > 1048576) {
    napi_throw_range_error(env, "ERR_READ_SIZE",
                           "Read size must be between 0 and 1 MiB");
    return nullptr;
  }
  std::string b(static_cast<size_t>(size), '\0');
  ssize_t r;
  do {
    r = read(h->fd, b.data(), b.size());
  } while (r < 0 && errno == EINTR);
  if (r < 0) {
    throw_errno(env, "read");
    return nullptr;
  }
  if (r == 0) {
    napi_value eof;
    napi_get_null(env, &eof);
    return eof;
  }
  napi_value out;
  void *copied = nullptr;
  napi_create_buffer_copy(env, static_cast<size_t>(r), b.data(), &copied, &out);
  return out;
}
napi_value write_handle(napi_env env, napi_callback_info info) {
  size_t n = 2;
  napi_value a[2];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  if (reject_read_only(env, h, "Cannot write through a read-only handle"))
    return nullptr;
  size_t len = 0;
  if (n != 2 ||
      napi_get_value_string_utf8(env, a[1], nullptr, 0, &len) != napi_ok) {
    napi_throw_type_error(env, "ERR_WRITE_VALUE", "Expected string data");
    return nullptr;
  }
  std::string b(len + 1, '\0');
  napi_get_value_string_utf8(env, a[1], b.data(), len + 1, &len);
  size_t off = 0;
  while (off < len) {
    ssize_t w = write(h->fd, b.data() + off, len - off);
    if (w < 0 && errno == EINTR)
      continue;
    if (w <= 0) {
      throw_errno(env, "write");
      return nullptr;
    }
    off += static_cast<size_t>(w);
  }
  napi_value out;
  napi_create_uint32(env, static_cast<uint32_t>(off), &out);
  return out;
}
napi_value write_bytes(napi_env env, napi_callback_info info) {
  size_t n = 2;
  napi_value a[2];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  if (reject_read_only(env, h, "Cannot write through a read-only handle"))
    return nullptr;
  void *data = nullptr;
  size_t len = 0;
  if (n != 2 || napi_get_buffer_info(env, a[1], &data, &len) != napi_ok) {
    napi_throw_type_error(env, "ERR_WRITE_BYTES",
                          "Expected Buffer or Uint8Array");
    return nullptr;
  }
  size_t off = 0;
  while (off < len) {
    ssize_t w = write(h->fd, static_cast<char *>(data) + off, len - off);
    if (w < 0 && errno == EINTR)
      continue;
    if (w <= 0) {
      throw_errno(env, "write bytes");
      return nullptr;
    }
    off += static_cast<size_t>(w);
  }
  napi_value out;
  napi_create_double(env, static_cast<double>(off), &out);
  return out;
}
napi_value lock_handle(napi_env env, napi_callback_info info) {
  size_t n = 2;
  napi_value a[2];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  if (reject_read_only(env, h, "Cannot lock through a read-only handle"))
    return nullptr;
  bool exclusive = false;
  if (n != 2 || napi_get_value_bool(env, a[1], &exclusive) != napi_ok) {
    napi_throw_type_error(env, "ERR_LOCK_MODE", "Expected exclusive boolean");
    return nullptr;
  }
  if (flock(h->fd, (exclusive ? LOCK_EX : LOCK_SH) | LOCK_NB) < 0) {
    if (errno == EWOULDBLOCK || errno == EAGAIN) {
      napi_value f;
      napi_get_boolean(env, false, &f);
      return f;
    }
    throw_errno(env, "flock");
    return nullptr;
  }
  napi_value t;
  napi_get_boolean(env, true, &t);
  return t;
}
napi_value unlock_handle(napi_env env, napi_callback_info info) {
  size_t n = 1;
  napi_value a[1];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  if (reject_read_only(env, h, "Cannot unlock through a read-only handle"))
    return nullptr;
  if (flock(h->fd, LOCK_UN) < 0) {
    throw_errno(env, "unlock");
    return nullptr;
  }
  napi_value u;
  napi_get_undefined(env, &u);
  return u;
}
napi_value stat_handle(napi_env env, napi_callback_info info) {
  size_t n = 1;
  napi_value a[1];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  struct stat s {};
  if (fstat(h->fd, &s) < 0) {
    throw_errno(env, "fstat");
    return nullptr;
  }
  napi_value out, v;
  napi_create_object(env, &out);
  napi_get_boolean(env, S_ISREG(s.st_mode), &v);
  napi_set_named_property(env, out, "file", v);
  napi_get_boolean(env, S_ISDIR(s.st_mode), &v);
  napi_set_named_property(env, out, "directory", v);
  napi_create_uint32(env, static_cast<uint32_t>(s.st_uid), &v);
  napi_set_named_property(env, out, "uid", v);
  napi_create_uint32(env, static_cast<uint32_t>(s.st_mode & 07777), &v);
  napi_set_named_property(env, out, "mode", v);
  napi_create_double(env, static_cast<double>(s.st_dev), &v);
  napi_set_named_property(env, out, "device", v);
  napi_create_double(env, static_cast<double>(s.st_ino), &v);
  napi_set_named_property(env, out, "inode", v);
  return out;
}
napi_value stat_child(napi_env env, napi_callback_info info) {
  size_t n = 2;
  napi_value a[2];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  size_t z = 0;
  napi_get_value_string_utf8(env, a[1], nullptr, 0, &z);
  std::string name(z + 1, '\0');
  napi_get_value_string_utf8(env, a[1], name.data(), z + 1, &z);
  name.resize(z);
  if (name.empty() || name.find('/') != std::string::npos || name == "." ||
      name == "..") {
    napi_throw_error(env, "ERR_INVALID_NAME", "Expected one child name");
    return nullptr;
  }
  struct stat s {};
  if (fstatat(h->fd, name.c_str(), &s, AT_SYMLINK_NOFOLLOW) < 0) {
    if (errno == ENOENT) {
      napi_value v;
      napi_get_null(env, &v);
      return v;
    }
    throw_errno(env, "fstatat");
    return nullptr;
  }
  napi_value out, v;
  napi_create_object(env, &out);
  napi_get_boolean(env, S_ISREG(s.st_mode), &v);
  napi_set_named_property(env, out, "file", v);
  napi_get_boolean(env, S_ISDIR(s.st_mode), &v);
  napi_set_named_property(env, out, "directory", v);
  napi_create_uint32(env, static_cast<uint32_t>(s.st_uid), &v);
  napi_set_named_property(env, out, "uid", v);
  napi_create_uint32(env, static_cast<uint32_t>(s.st_mode & 07777), &v);
  napi_set_named_property(env, out, "mode", v);
  napi_create_double(env, static_cast<double>(s.st_dev), &v);
  napi_set_named_property(env, out, "device", v);
  napi_create_double(env, static_cast<double>(s.st_ino), &v);
  napi_set_named_property(env, out, "inode", v);
  return out;
}
napi_value mkdir_child(napi_env env, napi_callback_info info) {
  size_t n = 2;
  napi_value a[2];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  if (reject_read_only(env, h, "Cannot create children through a read-only handle"))
    return nullptr;
  size_t len = 0;
  napi_get_value_string_utf8(env, a[1], nullptr, 0, &len);
  std::string name(len + 1, '\0');
  napi_get_value_string_utf8(env, a[1], name.data(), len + 1, &len);
  if (name.find('/') != std::string::npos || name == "." || name == "..") {
    napi_throw_error(env, "ERR_INVALID_NAME", "Expected one child name");
    return nullptr;
  }
  if (mkdirat(h->fd, name.c_str(), 0700) < 0) {
    throw_errno(env, "mkdirat");
    return nullptr;
  }
  napi_value u;
  napi_get_undefined(env, &u);
  return u;
}
napi_value unlink_child(napi_env env, napi_callback_info info) {
  size_t n = 3;
  napi_value a[3];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  if (reject_read_only(env, h, "Cannot remove children through a read-only handle"))
    return nullptr;
  size_t len = 0;
  napi_get_value_string_utf8(env, a[1], nullptr, 0, &len);
  std::string name(len + 1, '\0');
  napi_get_value_string_utf8(env, a[1], name.data(), len + 1, &len);
  bool directory = false;
  if (n != 3 || napi_get_value_bool(env, a[2], &directory) != napi_ok) {
    napi_throw_type_error(env, "ERR_INVALID_MODE",
                          "Removal mode must be a boolean");
    return nullptr;
  }
  if (name.find('/') != std::string::npos || name == "." || name == "..") {
    napi_throw_error(env, "ERR_INVALID_NAME", "Expected one child name");
    return nullptr;
  }
  if (unlinkat(h->fd, name.c_str(), directory ? AT_REMOVEDIR : 0) < 0) {
    throw_errno(env, "unlinkat");
    return nullptr;
  }
  napi_value u;
  napi_get_undefined(env, &u);
  return u;
}
napi_value rename_child(napi_env env, napi_callback_info info) {
  size_t n = 3;
  napi_value a[3];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *h = get(env, a[0]);
  if (!h)
    return nullptr;
  if (reject_read_only(env, h, "Cannot rename children through a read-only handle"))
    return nullptr;
  std::string names[2];
  for (int i = 0; i < 2; i++) {
    size_t len = 0;
    napi_get_value_string_utf8(env, a[i + 1], nullptr, 0, &len);
    names[i].resize(len + 1);
    napi_get_value_string_utf8(env, a[i + 1], names[i].data(), len + 1, &len);
    names[i].resize(len);
    if (names[i].find('/') != std::string::npos || names[i] == "." ||
        names[i] == "..") {
      napi_throw_error(env, "ERR_INVALID_NAME", "Expected one child name");
      return nullptr;
    }
  }
  if (renameat(h->fd, names[0].c_str(), h->fd, names[1].c_str()) < 0) {
    throw_errno(env, "renameat");
    return nullptr;
  }
  napi_value u;
  napi_get_undefined(env, &u);
  return u;
}
napi_value rename_between(napi_env env, napi_callback_info info) {
  size_t n = 4;
  napi_value a[4];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *s = get(env, a[0]);
  auto *d = get(env, a[2]);
  if (!s || !d)
    return nullptr;
  if (s->read_only || d->read_only) {
    napi_throw_error(env, "ERR_READ_ONLY_HANDLE",
                     "Cannot rename using a read-only directory handle");
    return nullptr;
  }
  std::string names[2];
  for (int i = 0; i < 2; i++) {
    size_t z = 0;
    napi_get_value_string_utf8(env, a[i ? 3 : 1], nullptr, 0, &z);
    names[i].resize(z + 1);
    napi_get_value_string_utf8(env, a[i ? 3 : 1], names[i].data(), z + 1, &z);
    names[i].resize(z);
    if (names[i].empty() || names[i].find('/') != std::string::npos ||
        names[i] == "." || names[i] == "..") {
      napi_throw_error(env, "ERR_INVALID_NAME", "Expected one child name");
      return nullptr;
    }
  }
  if (renameat(s->fd, names[0].c_str(), d->fd, names[1].c_str()) < 0) {
    throw_errno(env, "renameat between directories");
    return nullptr;
  }
  napi_value u;
  napi_get_undefined(env, &u);
  return u;
}
napi_value rename_no_replace(napi_env env, napi_callback_info info) {
  size_t n = 4;
  napi_value a[4];
  napi_get_cb_info(env, info, &n, a, nullptr, nullptr);
  auto *s = get(env, a[0]);
  auto *d = get(env, a[2]);
  if (!s || !d)
    return nullptr;
  if (s->read_only || d->read_only) {
    napi_throw_error(env, "ERR_READ_ONLY_HANDLE",
                     "Cannot rename using a read-only directory handle");
    return nullptr;
  }
  std::string names[2];
  for (int i = 0; i < 2; i++) {
    size_t z = 0;
    napi_get_value_string_utf8(env, a[i ? 3 : 1], nullptr, 0, &z);
    names[i].resize(z + 1);
    napi_get_value_string_utf8(env, a[i ? 3 : 1], names[i].data(), z + 1, &z);
    names[i].resize(z);
    if (names[i].empty() || names[i].find('/') != std::string::npos ||
        names[i] == "." || names[i] == "..") {
      napi_throw_error(env, "ERR_INVALID_NAME", "Expected one child name");
      return nullptr;
    }
  }
  int result;
#if defined(__APPLE__)
  result = renameatx_np(s->fd, names[0].c_str(), d->fd, names[1].c_str(),
                        RENAME_EXCL);
#elif defined(__linux__)
#ifndef RENAME_NOREPLACE
#define RENAME_NOREPLACE (1 << 0)
#endif
  result = static_cast<int>(syscall(SYS_renameat2, s->fd, names[0].c_str(),
                                    d->fd, names[1].c_str(), RENAME_NOREPLACE));
#else
  errno = ENOTSUP;
  result = -1;
#endif
  if (result < 0) {
    throw_errno(env, "atomic no-replace rename");
    return nullptr;
  }
  napi_value u;
  napi_get_undefined(env, &u);
  return u;
}
napi_value init(napi_env env, napi_value exports) {
  napi_property_descriptor p[] = {
      {"openRoot", 0, open_root, 0, 0, 0, napi_default, 0},
      {"openReadRoot", 0, open_read_root, 0, 0, 0, napi_default, 0},
      {"openChild", 0, open_child, 0, 0, 0, napi_default, 0},
      {"mkdirChild", 0, mkdir_child, 0, 0, 0, napi_default, 0},
      {"unlinkChild", 0, unlink_child, 0, 0, 0, napi_default, 0},
      {"renameChild", 0, rename_child, 0, 0, 0, napi_default, 0},
      {"renameBetween", 0, rename_between, 0, 0, 0, napi_default, 0},
      {"renameNoReplace", 0, rename_no_replace, 0, 0, 0, napi_default, 0},
      {"close", 0, close_handle, 0, 0, 0, napi_default, 0},
      {"sync", 0, sync_handle, 0, 0, 0, napi_default, 0},
      {"read", 0, read_handle, 0, 0, 0, napi_default, 0},
      {"readBytes", 0, read_bytes, 0, 0, 0, napi_default, 0},
      {"write", 0, write_handle, 0, 0, 0, napi_default, 0},
      {"writeBytes", 0, write_bytes, 0, 0, 0, napi_default, 0},
      {"tryLock", 0, lock_handle, 0, 0, 0, napi_default, 0},
      {"unlock", 0, unlock_handle, 0, 0, 0, napi_default, 0},
      {"stat", 0, stat_handle, 0, 0, 0, napi_default, 0},
      {"statChild", 0, stat_child, 0, 0, 0, napi_default, 0}};
  napi_define_properties(env, exports, 18, p);
  return exports;
}
} // namespace
NAPI_MODULE(NODE_GYP_MODULE_NAME, init)

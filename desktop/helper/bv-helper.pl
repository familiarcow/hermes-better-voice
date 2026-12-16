#!/usr/bin/perl
# Better Voice audio helper (macOS). Lowers the output volume while you dictate, for split setups where the Hermes
# gateway runs on another computer. Better Voice's desktop plugin talks to it on 127.0.0.1 only.
#
#   GET  /status                 -> {version, holding, platform, token_ok}   (no token needed; token_ok if one is sent)
#   POST /hold {level, lease_ms} -> lower to `level` % of the CURRENT volume (never raises), or renew the lease
#   POST /release                -> put the volume back
# hold/release need the X-BV-Token header (the token install.sh was given). Requests from web pages are refused:
# the Host must be 127.0.0.1/localhost, and an Origin other than none/null/file:// is rejected (CORS + Private
# Network Access headers are sent only for those).
#
# Restore guarantees: release; lease expiry (no renew for lease_ms, default 3 s); SIGTERM/SIGINT/SIGHUP; a state file
# written BEFORE lowering is replayed at the next start (launchd KeepAlive restarts a crashed helper at once).
# A volume the user changed mid-take (not within 2 steps of the lowered value) is left alone.
# Unused for 30 days -> it uninstalls itself. Core Perl modules only; no network beyond 127.0.0.1.
use strict;
use warnings;
use IO::Socket::INET;
use IO::Select;
use JSON::PP;
use Time::HiRes qw(time sleep);
use POSIX qw(setsid);

my $VERSION = '1.0';
my $LEASE_DEFAULT_MS = 3000;
my $TOLERANCE = 2;
my $IDLE_REMOVE_S = 30 * 86400;
my $MAX_BODY = 4096;

my %opt = (
    port  => 47821,
    dir   => "$ENV{HOME}/Library/Application Support/Better Voice/helper",
    label => 'com.familiarcow.better-voice-helper',
);
my $restore_only = 0;
while (@ARGV) {
    my $a = shift @ARGV;
    if    ($a eq '--port')         { $opt{port}  = shift @ARGV }
    elsif ($a eq '--dir')          { $opt{dir}   = shift @ARGV }
    elsif ($a eq '--label')        { $opt{label} = shift @ARGV }
    elsif ($a eq '--restore-only') { $restore_only = 1 }
    elsif ($a eq '--version')      { print "$VERSION\n"; exit 0 }
    else                           { die "unknown argument: $a\n" }
}
die "bad port\n" unless defined $opt{port} && $opt{port} =~ /^\d+$/ && $opt{port} >= 1024 && $opt{port} <= 65535;
die "bad label\n" unless $opt{label} =~ /^[A-Za-z0-9.-]+$/;
my $DIR = $opt{dir};
my $STATE = "$DIR/state.json";
my $TOKENF = "$DIR/token";
my $SEEN = "$DIR/last-seen";

sub logm { my $t = POSIX::strftime('%Y-%m-%d %H:%M:%S', localtime); print STDERR "[$t] $_[0]\n" }

# ── volume (osascript; BV_HELPER_FAKE_VOLUME=<file> swaps in a file for tests on machines without audio) ──
my $FAKE = $ENV{BV_HELPER_FAKE_VOLUME};
sub osa {
    my ($script) = @_;
    my $pid = open(my $fh, '-|');
    return undef unless defined $pid;
    if (!$pid) {
        open(STDERR, '>', '/dev/null');
        my @argv = ('/usr/bin/osascript', '-e', $script);
        exec { $argv[0] } @argv or POSIX::_exit(127);   # program + argv list: never through a shell
    }
    local $/;
    my $out = <$fh>;
    close $fh;
    return undef if $?;
    $out = '' unless defined $out;
    $out =~ s/\s+\z//;
    return $out;
}
# (volume or undef if the device has no volume control, muted, error)
sub vol_get {
    if ($FAKE) {
        open(my $f, '<', $FAKE) or return (undef, 0, 'fake missing');
        my $s = <$f>; close $f; chomp $s;
        return ($s eq 'none' ? undef : int($s), 0, '');
    }
    my $s = osa('get volume settings');
    return (undef, 0, 'osascript failed') unless defined $s;
    my ($v) = $s =~ /output volume:(\d+)/;
    my $muted = $s =~ /output muted:true/ ? 1 : 0;
    return (defined $v ? $v + 0 : undef, $muted, '');
}
sub vol_set {
    my $n = int($_[0]);
    $n = 0 if $n < 0;
    $n = 100 if $n > 100;
    if ($FAKE) { open(my $f, '>', $FAKE) or return 0; print $f "$n\n"; close $f; return 1 }
    return defined osa("set volume output volume $n") ? 1 : 0;
}

# ── state ──
my $held;          # {orig, ducked, until}
my $last = '';
my $JSON = JSON::PP->new->canonical(1);

sub write_state {
    my ($d) = @_;
    my $tmp = "$STATE.tmp";
    open(my $f, '>', $tmp) or return 0;
    print $f $JSON->encode($d);
    close $f;
    return rename($tmp, $STATE);
}
sub clear_state { unlink $STATE }

sub restore_to {
    my ($orig, $ducked, $why) = @_;
    my ($cur, undef, $err) = vol_get();
    return "$why: could not read volume ($err); left as is" if $err;
    return "$why: output has no volume control; left as is" unless defined $cur;
    return "$why: volume left at $cur (changed by the user from $ducked)"
        if defined $ducked && abs($cur - $ducked) > $TOLERANCE;
    vol_set($orig) if $cur != $orig;
    return "$why: volume $cur->$orig";
}

sub recover {
    return '' unless -e $STATE;
    my $d = eval { local $/; open(my $f, '<', $STATE) or die; my $s = <$f>; close $f; $JSON->decode($s) };
    my $msg = 'stale state file unreadable; removed';
    if ($d && defined $d->{orig} && $d->{orig} =~ /^\d+$/ && $d->{orig} <= 100) {
        my $ducked = defined $d->{ducked} ? $d->{ducked} : $d->{target};
        $msg = restore_to($d->{orig}, $ducked, 'restored(stale state file)');
    }
    clear_state();
    $last = $msg;
    logm($msg);
    return $msg;
}

sub target_for {
    my ($cur, $level) = @_;
    return undef if !defined $cur || $cur <= 0;
    $level = 0 if $level < 0;
    $level = 50 if $level > 50;
    my $t = int($cur * $level / 100 + 0.5);
    return $t < $cur ? $t : undef;
}

sub hold {
    my ($level, $lease_ms) = @_;
    $lease_ms = $LEASE_DEFAULT_MS unless defined $lease_ms && $lease_ms =~ /^\d+(\.\d+)?$/;
    $lease_ms = 1000 if $lease_ms < 1000;
    $lease_ms = 10000 if $lease_ms > 10000;
    if ($held) {
        $held->{until} = time + $lease_ms / 1000;
        return { ok => JSON::PP::true, holding => JSON::PP::true, renewed => JSON::PP::true };
    }
    my ($cur, $muted, $err) = vol_get();
    return { ok => JSON::PP::false, error => 'volume_read_failed' } if $err;
    return { ok => JSON::PP::true, holding => JSON::PP::false, reason => 'muted' } if $muted;
    return { ok => JSON::PP::true, holding => JSON::PP::false, reason => 'no_volume_control' } unless defined $cur;
    my $target = target_for($cur, $level);
    return { ok => JSON::PP::true, holding => JSON::PP::false, reason => 'not_lower', volume => $cur } unless defined $target;
    write_state({ orig => $cur, target => $target, pid => $$, at => time });
    unless (vol_set($target)) { vol_set($cur); clear_state(); return { ok => JSON::PP::false, error => 'volume_set_failed' } }
    my ($ducked) = vol_get();
    $ducked = $target unless defined $ducked;
    ($cur, $ducked) = ($cur + 0, $ducked + 0);
    write_state({ orig => $cur, target => $target, ducked => $ducked, pid => $$, at => time });
    $held = { orig => $cur, ducked => $ducked, until => time + $lease_ms / 1000 };
    logm("lowered: volume $cur->$ducked");
    return { ok => JSON::PP::true, holding => JSON::PP::true, from => $cur, to => $ducked };
}

sub release {
    my ($why) = @_;
    return { ok => JSON::PP::true, holding => JSON::PP::false } unless $held;
    my $h = $held;
    undef $held;
    my $msg = restore_to($h->{orig}, $h->{ducked}, $why || 'restored(release)');
    clear_state();
    $last = $msg;
    logm($msg);
    return { ok => JSON::PP::true, holding => JSON::PP::false, restored => $msg };
}

if ($restore_only) { my $m = recover(); print(($m || 'nothing to restore') . "\n"); exit 0 }

# ── start-up ──
mkdir $DIR unless -d $DIR;
if (-e "$DIR/helper.log" && -s "$DIR/helper.log" > 1_000_000) { truncate("$DIR/helper.log", 0) }
recover();
unless (-e $SEEN) { open(my $f, '>', $SEEN); close $f if $f }
my $seen_touched = 0;
sub touch_seen { my $now = time; return if $now - $seen_touched < 3600; utime(undef, undef, $SEEN) or do { open(my $f, '>', $SEEN); close $f if $f }; $seen_touched = $now }

for my $sig (qw(TERM INT HUP)) {
    $SIG{$sig} = sub { release("restored(SIG$sig)"); exit 0 };
}
$SIG{PIPE} = 'IGNORE';

my $srv = IO::Socket::INET->new(LocalAddr => '127.0.0.1', LocalPort => $opt{port}, Proto => 'tcp', Listen => 16, ReuseAddr => 1)
    or die "cannot listen on 127.0.0.1:$opt{port}: $!\n";
logm("Better Voice helper v$VERSION listening on 127.0.0.1:$opt{port}");

sub read_token {
    open(my $f, '<', $TOKENF) or return '';
    my $t = <$f>; close $f;
    $t = '' unless defined $t;
    $t =~ s/\s+//g;
    return $t;
}
sub same {
    my ($a, $b) = @_;
    return 0 unless length($a) && length($a) == length($b);
    my $r = 0;
    $r |= ord(substr($a, $_, 1)) ^ ord(substr($b, $_, 1)) for 0 .. length($a) - 1;
    return $r == 0;
}

my %REASON = (200 => 'OK', 204 => 'No Content', 400 => 'Bad Request', 401 => 'Unauthorized', 403 => 'Forbidden',
    404 => 'Not Found', 405 => 'Method Not Allowed', 413 => 'Payload Too Large', 500 => 'Internal Server Error');

sub respond {
    my ($c, $code, $body, $origin, $extra) = @_;
    my $payload = defined $body ? $JSON->encode($body) : '';
    my $h = "HTTP/1.1 $code $REASON{$code}\r\nConnection: close\r\nCache-Control: no-store\r\n";
    $h .= "Content-Type: application/json\r\n" if length $payload;
    $h .= 'Content-Length: ' . length($payload) . "\r\n";
    if (defined $origin) {
        $h .= "Access-Control-Allow-Origin: $origin\r\nVary: Origin\r\n";
    }
    $h .= $extra if $extra;
    syswrite($c, "$h\r\n$payload");
}

sub handle {
    my ($c) = @_;
    my $buf = '';
    my $deadline = time + 1.5;
    my $cs = IO::Select->new($c);
    my ($head, $body);
    while (time < $deadline) {
        last unless $cs->can_read($deadline - time);
        my $n = sysread($c, $buf, 8192, length $buf);
        last unless $n;
        if (!defined $head && (my $i = index($buf, "\r\n\r\n")) >= 0) {
            $head = substr($buf, 0, $i);
            $body = substr($buf, $i + 4);
        }
        if (defined $head) {
            my ($len) = $head =~ /^content-length:\s*(\d+)\s*$/im;
            $len ||= 0;
            return respond($c, 413, { error => 'too_large' }) if $len > $MAX_BODY;
            $body = substr($buf, index($buf, "\r\n\r\n") + 4);
            last if length($body) >= $len;
        }
        return respond($c, 413, { error => 'too_large' }) if length($buf) > $MAX_BODY + 8192;
    }
    return unless defined $head;
    my @lines = split /\r\n/, $head;
    my ($method, $path) = (shift(@lines) // '') =~ m{^([A-Z]+) (\S+) HTTP/1\.[01]$};
    return respond($c, 400, { error => 'bad_request' }) unless $method;
    my %hd;
    for (@lines) { my ($k, $v) = /^([^:]+):\s*(.*?)\s*$/ or next; $hd{lc $k} = $v }
    $path =~ s/\?.*//;

    # DNS rebinding: only our own loopback name
    my $host = $hd{host} // '';
    return respond($c, 403, { error => 'bad_host' }) unless $host =~ /^(127\.0\.0\.1|localhost)(:$opt{port})?$/i;
    # web pages always send an Origin; Hermes Desktop's file:// renderer sends none or "null"
    my $origin = $hd{origin};
    if (defined $origin && $origin ne 'null' && $origin ne 'file://') {
        return respond($c, 403, { error => 'origin_not_allowed' });
    }

    if ($method eq 'OPTIONS') {
        return respond($c, 204, undef, $origin // 'null',
            "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n" .
            "Access-Control-Allow-Headers: content-type, x-bv-token\r\n" .
            "Access-Control-Allow-Private-Network: true\r\nAccess-Control-Max-Age: 600\r\n");
    }
    my $pna = "Access-Control-Allow-Private-Network: true\r\n";
    my $token = read_token();
    my $sent = $hd{'x-bv-token'};
    my $token_ok = defined $sent ? (same($sent, $token) ? 1 : 0) : undef;

    if ($path eq '/status') {
        return respond($c, 405, { error => 'method' }, $origin, $pna) unless $method eq 'GET';
        touch_seen();
        return respond($c, 200, {
            version => $VERSION, holding => ($held ? JSON::PP::true : JSON::PP::false), platform => 'darwin',
            port => $opt{port} + 0, last => $last,
            token_ok => (defined $token_ok ? ($token_ok ? JSON::PP::true : JSON::PP::false) : undef),
        }, $origin, $pna);
    }
    if ($path eq '/hold' || $path eq '/release') {
        return respond($c, 405, { error => 'method' }, $origin, $pna) unless $method eq 'POST';
        return respond($c, 401, { error => 'token' }, $origin, $pna) unless $token_ok;
        touch_seen();
        if ($path eq '/release') { return respond($c, 200, release(), $origin, $pna) }
        my $b = eval { length($body) ? $JSON->decode($body) : {} };
        return respond($c, 400, { error => 'bad_json' }, $origin, $pna) unless ref $b eq 'HASH';
        my $level = $b->{level};
        return respond($c, 400, { error => 'bad_level' }, $origin, $pna)
            unless defined $level && !ref $level && $level =~ /^\d+(\.\d+)?$/ && $level <= 100;
        my $r = hold($level, $b->{lease_ms});
        return respond($c, $r->{error} ? 500 : 200, $r, $origin, $pna);
    }
    return respond($c, 404, { error => 'not_found' }, $origin, $pna);
}

sub self_remove {
    logm('unused for 30 days: uninstalling');
    release('restored(self-removal)');
    my $un = "$DIR/uninstall.sh";
    return unless -e $un;
    my $pid = fork();
    if (defined $pid && $pid == 0) {
        setsid();
        $ENV{BV_HELPER_LABEL} = $opt{label};
        $ENV{BV_HELPER_PORT} = $opt{port};
        $ENV{BV_HELPER_DIR} = $DIR;
        my @argv = ('/bin/bash', $un, '--self');
        exec { $argv[0] } @argv or POSIX::_exit(1);
    }
    sleep 60;   # uninstall.sh boots this job out; don't exit early (KeepAlive would restart us)
    exit 0;
}

my $sel = IO::Select->new($srv);
my $next_idle_check = time + 60;
while (1) {
    if ($sel->can_read(0.25)) {
        my $c = $srv->accept;
        if ($c) { eval { handle($c) }; logm("request failed: $@") if $@; close $c }
    }
    release('restored(lease expired)') if $held && time >= $held->{until};
    if (time >= $next_idle_check) {
        $next_idle_check = time + 3600;
        my $mtime = (stat $SEEN)[9];
        self_remove() if !$held && defined $mtime && time - $mtime > $IDLE_REMOVE_S;
    }
}

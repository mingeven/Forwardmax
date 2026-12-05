package reality

import (
	"crypto/ecdh"
	"encoding/base64"
	"net"
	"net/netip"
	"regexp"
	"strconv"

	"github.com/poouo/Forwardx/agent/httpsproxy"
)

const MaxRules = 16

type Spec struct {
	Protocol    string  `json:"protocol,omitempty"`
	ResourceKey string  `json:"resourceKey,omitempty"`
	Password    string  `json:"password,omitempty"`
	AllowHTTP   bool    `json:"allowHTTP,omitempty"`
	AllowTLS    bool    `json:"allowTLS,omitempty"`
	PrivateCA   bool    `json:"privateCA,omitempty"`
	HopPorts    int     `json:"hopPorts,omitempty"`
	Congestion  string  `json:"congestion,omitempty"`
	SendMbps    int     `json:"sendMbps,omitempty"`
	ReceiveMbps int     `json:"receiveMbps,omitempty"`
	ID          string  `json:"id"`
	Revision    int     `json:"revision"`
	State       string  `json:"state"`
	HostIP      string  `json:"hostIP"`
	Port        int     `json:"port"`
	TargetIP    string  `json:"targetIP"`
	TargetPort  int     `json:"targetPort"`
	CoverIP     string  `json:"coverIP"`
	ServerName  string  `json:"serverName"`
	UUID        string  `json:"uuid"`
	PrivateKey  string  `json:"privateKey"`
	ShortID     string  `json:"shortID"`
	RateMbps    float64 `json:"rateMbps"`
}

var (
	resourceID = regexp.MustCompile("^[a-f0-9]{32}$")
	clientID   = regexp.MustCompile("^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$")
	shortID    = regexp.MustCompile("^[a-f0-9]{16}$")
)

func (s Spec) valid() bool {
	if !resourceID.MatchString(s.ID) || s.Revision < 1 {
		return false
	}
	if s.State == "delete" || s.State == "stopped" {
		return true
	}
	if s.State != "enabled" || s.Port < 1 || s.Port > 65535 ||
		s.TargetPort < 1 || s.TargetPort > 65535 || s.RateMbps < 0 || s.RateMbps > 10000 ||
		!httpsproxy.Domain(s.ServerName) {
		return false
	}
	local := map[string]bool{s.HostIP: true}
	if addresses, err := net.InterfaceAddrs(); err == nil {
		for _, address := range addresses {
			if prefix, err := netip.ParsePrefix(address.String()); err == nil {
				local[prefix.Addr().String()] = true
			}
		}
	}
	for _, value := range []string{s.HostIP, s.TargetIP} {
		ip, err := netip.ParseAddr(value)
		if err != nil || !httpsproxy.IsPublicIPv4(ip) {
			return false
		}
	}
	if local[s.TargetIP] {
		return false
	}
	switch s.Protocol {
	case "hysteria":
		password, err := base64.RawURLEncoding.DecodeString(s.Password)
		return err == nil && len(password) == 32 && resourceID.MatchString(s.ResourceKey) &&
			(s.HopPorts == 0 || (s.HopPorts >= 2 && s.HopPorts <= MaxHysteriaHopPorts && s.Port+s.HopPorts-1 <= 65535)) &&
			s.SendMbps >= 0 && s.SendMbps <= 1000 && s.ReceiveMbps >= 0 && s.ReceiveMbps <= 1000 &&
			(s.Congestion == "" || s.Congestion == "bbr" || (s.Congestion == "brutal" && s.SendMbps > 0 && s.ReceiveMbps > 0))
	case "", "reality":
		cover, err := netip.ParseAddr(s.CoverIP)
		_, key := s.publicKey()
		return err == nil && httpsproxy.IsPublicIPv4(cover) && !local[s.CoverIP] &&
			key && clientID.MatchString(s.UUID) && shortID.MatchString(s.ShortID)
	default:
		return false
	}
}

func (s Spec) publicKey() (string, bool) {
	raw, err := base64.RawURLEncoding.DecodeString(s.PrivateKey)
	if err != nil {
		return "", false
	}
	key, err := ecdh.X25519().NewPrivateKey(raw)
	if err != nil {
		return "", false
	}
	return base64.RawURLEncoding.EncodeToString(key.PublicKey().Bytes()), true
}

type object = map[string]any

func serverProfile(s Spec, listen, cover string, relayPort int, relaySecret string) object {
	return object{
		"log": object{"loglevel": "none"},
		"inbounds": []object{{
			"tag": "reality", "listen": listen, "port": s.Port, "protocol": "vless",
			"settings": object{"clients": []object{{"id": s.UUID}}, "decryption": "none"},
			"streamSettings": object{"network": "raw", "security": "reality", "realitySettings": object{
				"target": cover, "serverNames": []string{s.ServerName}, "privateKey": s.PrivateKey, "shortIds": []string{s.ShortID},
			}},
		}},
		"outbounds": []object{
			{"tag": "deny", "protocol": "blackhole"},
			{"tag": "fixed", "protocol": "socks", "settings": object{"servers": []object{{
				"address": "127.0.0.1", "port": relayPort, "users": []object{{"user": "forwardmax", "pass": relaySecret}},
			}}}},
		},
		"routing": object{"domainStrategy": "AsIs", "rules": []object{{
			"type": "field", "inboundTag": []string{"reality"}, "network": "tcp", "ip": []string{s.TargetIP + "/32"},
			"port": strconv.Itoa(s.TargetPort), "outboundTag": "fixed",
		}}},
	}
}

func clientProfile(s Spec, serverIP string, socksPort int, secret string) object {
	public, _ := s.publicKey()
	return object{
		"log":      object{"loglevel": "none"},
		"inbounds": []object{{"listen": "127.0.0.1", "port": socksPort, "protocol": "socks", "settings": object{"auth": "password", "accounts": []object{{"user": "forwardmax", "pass": secret}}, "udp": false}}},
		"outbounds": []object{{"protocol": "vless", "settings": object{"vnext": []object{{
			"address": serverIP, "port": s.Port, "users": []object{{"id": s.UUID, "encryption": "none"}},
		}}}, "streamSettings": object{"network": "raw", "security": "reality", "realitySettings": object{
			"serverName": s.ServerName, "password": public, "shortId": s.ShortID, "fingerprint": "chrome",
		}}}},
	}
}

// A numeric non-wildcard listener prevents Go/Xray from opening a dual-stack socket.
func ingressIPv4(preferred string) string {
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		return ""
	}
	seen := make(map[string]bool)
	for _, addr := range addrs {
		prefix, err := netip.ParsePrefix(addr.String())
		if err != nil || !prefix.Addr().Is4() || prefix.Addr().IsLoopback() || prefix.Addr().IsLinkLocalUnicast() {
			continue
		}
		candidate := prefix.Addr().String()
		if candidate == preferred {
			return preferred
		}
		seen[candidate] = true
	}
	if len(seen) == 1 {
		for candidate := range seen {
			return candidate
		}
	}
	return ""
}

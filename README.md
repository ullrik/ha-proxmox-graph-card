# ha-proxmox-graph-card
En complément de ha-proxmox-card pour visualiser la RAM et CPU en graphique

```python 
type: custom:proxmox-graph-card
title: Proxmox - Surveillance
history_hours: 24
refresh_minutes: 5
show_nodes: true
show_qemu: true
show_lxc: true
memory_sensors:
  '103':
    use: sensor.memory_use
    free: sensor.memory_free
    percent: sensor.memory_use_percent
```python 

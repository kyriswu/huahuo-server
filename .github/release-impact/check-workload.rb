require 'yaml'

role, image = ARGV
workload = YAML.safe_load(STDIN.read)
kind = role == 'migrate' ? 'Job' : 'Deployment'
abort "#{role}: expected #{kind}" unless workload.fetch('kind') == kind
containers = workload.fetch('spec').fetch('template').fetch('spec').fetch('containers')
container = containers.find { |item| item.fetch('name') == role }
abort "#{role}: expected container with the rendered image" unless container && container.fetch('image') == image

service_role = role == 'api' ? 'api-server' : role
env = container.fetch('env').select { |entry| entry.fetch('name') == 'SERVICE_ROLE' }
abort "#{role}: expected SERVICE_ROLE=#{service_role}" unless env.map { |entry| entry['value'] } == [service_role]
command = container.fetch('command') + container.fetch('args', [])
abort "#{role}: expected a Node entrypoint" unless command.first == 'node'
if role == 'migrate'
  abort 'migrate: missing inline migration program' unless command[1, 2] == ['--input-type=module', '-e'] && command.length == 4 && !command.last.strip.empty?
else
  entrypoint = "dist/entrypoints/#{service_role}.js"
  program = command.drop(1).find { |argument| !argument.start_with?('-') }
  abort "#{role}: expected #{entrypoint}, got #{program.inspect}" unless program == entrypoint
end
